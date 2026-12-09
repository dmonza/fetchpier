import { promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import type { Environment } from '@shared/types'
import { isReservedVariableName } from '@shared/lib/dynamic-variables'
import { deriveEnvFolderName } from '@shared/lib/env-folder-name'
import { CoreError } from '../shared/context'
import { describeError } from '../shared/describe-error'
import { isEncryptedValue } from '../secrets/crypto'
import { assertSafeIdentifier, resolveInsideWorkspace } from './safe-path'
import { atomicWriteFile, renameWithRetry } from './atomic-write'

/** Top-level workspace folder that holds one sub-folder per environment. */
export const ENVIRONMENTS_DIR = 'environments'
/** Filename of the per-environment configuration inside its folder. */
export const ENV_CONFIG_FILE = 'config.json'

export function envDirPath(workspacePath: string): string {
  return join(workspacePath, ENVIRONMENTS_DIR)
}

/**
 * Absolute path of a single environment's folder.
 *
 * **Keyed by folder name, never by identifier.** The identifier is opaque and is
 * never a path segment; callers holding one resolve it first with
 * {@link resolveEnvFolder}.
 */
export function envFolderPath(workspacePath: string, folderName: string): string {
  return join(envDirPath(workspacePath), folderName)
}

/** Absolute path of a single environment's `config.json`. Keyed by folder name. */
export function envConfigPath(workspacePath: string, folderName: string): string {
  return join(envFolderPath(workspacePath, folderName), ENV_CONFIG_FILE)
}

/**
 * Read a `config.json` from an absolute file path. REQ-0076: the format is the
 * unified single-`variables` map (value shape classifies — plain string, `enc:`
 * ciphertext, or `null` needs-value). The legacy split shape is **not** supported:
 * a `secrets` key fails closed (never silently dropped) so no secret is lost and no
 * partial environment is exposed; the file must be migrated by moving its entries
 * into `variables`.
 */
export async function readEnvFile(filePath: string): Promise<Environment> {
  const raw = await fs.readFile(filePath, 'utf-8')
  const json: unknown = JSON.parse(raw)
  // A file that parses but has the wrong shape is as unreadable as one that does
  // not parse: rejecting it here sends it down the same path (the listing reports
  // it, the CLI warns or exits 4). Letting it through made a single hand-written
  // environment without a `name` crash every listing of the workspace.
  const invalid = (detail: string): CoreError =>
    new CoreError('WORKSPACE_INVALID', `Environment config "${filePath}": ${detail}`)
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw invalid('expected a JSON object')
  }
  const parsed = json as {
    id?: unknown
    name?: unknown
    variables?: unknown
    secrets?: unknown
  }
  if (typeof parsed.id !== 'string' || parsed.id === '') {
    throw invalid('"id" must be a non-empty string')
  }
  if (typeof parsed.name !== 'string' || parsed.name === '') {
    throw invalid('"name" must be a non-empty string')
  }
  if (
    parsed.variables !== undefined &&
    (parsed.variables === null ||
      typeof parsed.variables !== 'object' ||
      Array.isArray(parsed.variables))
  ) {
    throw invalid('"variables" must be an object')
  }
  if (parsed.secrets !== undefined) {
    throw new CoreError(
      'WORKSPACE_INVALID',
      `Environment config "${filePath}" uses the legacy split format (a "secrets" map). ` +
        `Move its entries into "variables" — an "enc:v1:" value stays a secret and ` +
        `null stays needs-value — and remove the "secrets" key.`,
      { environmentId: parsed.id }
    )
  }
  return {
    id: parsed.id,
    name: parsed.name,
    variables: (parsed.variables as Record<string, string | null> | undefined) ?? {},
    // The folder is data that already exists on disk; it is deliberately not a
    // field of the file (§5.2 — a second copy would be a second source of truth).
    folder: basename(dirname(filePath))
  }
}

/** Whether a value is in a *secret* shape: needs-value (`null`) or `enc:` ciphertext. */
export function isSecretValueShape(value: unknown): value is string | null {
  return value === null || isEncryptedValue(value)
}

/**
 * Atomically write an environment's `config.json` (temp + rename).
 *
 * Keyed by `env.folder`, which is validated here (no slashes/`..`/NUL) and
 * re-confined to the workspace, because it can arrive from on-disk content (e.g.
 * a Git-shared workspace) or from a renderer payload, not just from a validated
 * IPC argument — an unvalidated folder would let a crafted value drive a write
 * outside the workspace (REQ-0070 security review, Vuln 1).
 *
 * Only `{ id, name, variables }` is serialized: the folder is data that already
 * exists on disk and storing it twice would create a second source of truth.
 */
export async function writeEnvFile(workspacePath: string, env: Environment): Promise<void> {
  assertSafeIdentifier(env.folder, 'environment folder')
  const folder = resolveInsideWorkspace(workspacePath, envFolderPath(workspacePath, env.folder))
  const filePath = join(folder, ENV_CONFIG_FILE)
  const serialized = { id: env.id, name: env.name, variables: env.variables }
  await atomicWriteFile(filePath, JSON.stringify(serialized, null, 2))
}

/** Derive a folder name, refusing a name that survives the derivation as nothing. */
function deriveFolderOrThrow(name: string): string {
  const folder = deriveEnvFolderName(name)
  if (!folder) {
    throw new Error(
      `ENVIRONMENT_NAME_EMPTY: "${name}" contains no letter or digit, so it maps to no folder name`
    )
  }
  return folder
}

/**
 * Folder names currently under `environments/`, lowercased for the
 * case-insensitive uniqueness rule (§6.3 — the two dominant desktop platforms
 * have case-insensitive filesystems, so two names must not land in folders that
 * differ only by case).
 */
async function readEnvFolderNames(workspacePath: string): Promise<string[]> {
  const dir = envDirPath(workspacePath)
  let entries: string[]
  try {
    entries = await fs.readdir(dir)
  } catch {
    return []
  }
  const folders: string[] = []
  for (const entry of entries) {
    try {
      const stat = await fs.stat(join(dir, entry))
      if (stat.isDirectory()) folders.push(entry)
    } catch {
      // Skip unreadable entries.
    }
  }
  return folders
}

/** Machine-local, gitignored sub-folder of an environment folder (cookie jar, local values). */
const ENV_STATE_DIR = '.state'

/**
 * Where the `.state/` of a reclaimed leftover folder is set aside (ISS-0170). It
 * stays under a `.state/` segment, so the default `**\/.state/` ignore covers it,
 * and outside `environments/`, whose every sub-folder — dot-folders included — is
 * read as a candidate environment.
 */
const SET_ASIDE_ENV_STATE_REL = join('.fetchpier', '.state', 'set-aside-environments')

/**
 * What a folder under `environments/` is:
 * - `environment` — its `config.json` reads;
 * - `unreadable` — a `config.json` exists but does not read (corrupt, merge
 *   conflict, permissions): it still occupies its name so nothing clobbers it;
 * - `leftover` — no `config.json`, and nothing but `.state/` (or nothing at all).
 *   That is what version control leaves when a teammate deletes or renames an
 *   environment: the tracked config goes, the ignored machine-local state stays.
 *   It is not an environment, so its name is free (ISS-0170);
 * - `foreign` — no `config.json` but other content. The product owns only
 *   `.state/`; anything else is the user's, so the folder keeps occupying its name.
 */
type EnvFolderKind = 'environment' | 'unreadable' | 'leftover' | 'foreign'

async function classifyEnvFolder(
  workspacePath: string,
  folder: string
): Promise<{ kind: EnvFolderKind; name?: string }> {
  try {
    return {
      kind: 'environment',
      name: (await readEnvFile(envConfigPath(workspacePath, folder))).name
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return { kind: 'unreadable' }
  }
  let entries: string[]
  try {
    entries = await fs.readdir(envFolderPath(workspacePath, folder))
  } catch {
    return { kind: 'unreadable' }
  }
  return { kind: entries.every((e) => e === ENV_STATE_DIR) ? 'leftover' : 'foreign' }
}

/**
 * Reject `folder` when another environment already occupies it. `exceptFolder`
 * is the folder the operation's own environment currently sits in, so renaming
 * to a name that derives to the folder it already occupies is not a collision.
 * The product never invents a disambiguated name: the folder is the public handle
 * a pipeline will use, so it must be one the user chose (§6.3).
 *
 * A **leftover** folder (see {@link classifyEnvFolder}) does not occupy the name:
 * the on-disk names of the matching leftovers (more than one only on a
 * case-sensitive filesystem) are returned so the writing caller can reclaim them
 * with {@link reclaimLeftoverFolder} first. Nothing is written here.
 */
async function assertFolderAvailable(
  workspacePath: string,
  folder: string,
  exceptFolder?: string
): Promise<string[]> {
  const target = folder.toLowerCase()
  if (exceptFolder && exceptFolder.toLowerCase() === target) return []
  const leftovers: string[] = []
  for (const existing of await readEnvFolderNames(workspacePath)) {
    if (existing.toLowerCase() !== target) continue
    const { kind, name } = await classifyEnvFolder(workspacePath, existing)
    if (kind === 'leftover') {
      leftovers.push(existing)
      continue
    }
    throw new Error(
      `ENVIRONMENT_NAME_CONFLICT: folder "${existing}" is already used by environment "${name ?? existing}"`
    )
  }
  return leftovers
}

/**
 * Free a leftover folder so an operation can land on it (ISS-0170, owner
 * decision 2c). Its `.state/` holds this machine's cookies and local overrides of
 * an environment that is gone here — possibly the only copy of a credential — so
 * it is never deleted and never inherited: a non-empty `.state/` is **moved
 * aside** to `.fetchpier/.state/set-aside-environments/<folder>-<ts>-<rand>/`; an
 * empty one is removed. Then the empty folder is removed (`rmdir`, which refuses a
 * folder something wrote into meanwhile). A failure propagates before the caller
 * writes anything, with the state still where it was or already set aside.
 */
async function reclaimLeftoverFolder(workspacePath: string, folder: string): Promise<void> {
  const dir = resolveInsideWorkspace(workspacePath, envFolderPath(workspacePath, folder))
  const state = join(dir, ENV_STATE_DIR)
  let stateEntries: string[] | null
  try {
    stateEntries = await fs.readdir(state)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    stateEntries = null
  }
  if (stateEntries && stateEntries.length === 0) {
    await fs.rmdir(state)
  } else if (stateEntries) {
    const parent = resolveInsideWorkspace(
      workspacePath,
      join(workspacePath, SET_ASIDE_ENV_STATE_REL)
    )
    await fs.mkdir(parent, { recursive: true })
    const stamp = new Date().toISOString().replace(/[-:.]/g, '')
    const target = join(parent, `${folder}-${stamp}-${randomUUID().slice(0, 8)}`)
    await renameWithRetry(state, target)
  }
  await fs.rmdir(dir)
}

/**
 * Check, without writing anything, that `name` can create a new environment:
 * it derives to a folder (`ENVIRONMENT_NAME_EMPTY` otherwise) that nothing under
 * `environments/` occupies (`ENVIRONMENT_NAME_CONFLICT` otherwise) — the same
 * rule `createEnvironmentFile` applies, so a leftover holding only `.state/` is
 * free (it is reclaimed by the create, not here). Lets a caller that writes other
 * files first fail before it has written any of them. Returns the derived folder.
 */
export async function assertEnvironmentNameAvailable(
  workspacePath: string,
  name: string
): Promise<string> {
  const folder = deriveFolderOrThrow(name)
  await assertFolderAvailable(workspacePath, folder)
  return folder
}

/**
 * Resolve an opaque identifier to the folder that holds it (§6.10).
 *
 * Every folder's `config.json` is read (in parallel, once each): a folder copied
 * by hand carries the same `id` as its source, and stopping at the first holder —
 * or at the folder named like the id — would send every operation on the copy to
 * the other folder (ISS-0198). An id held by more than one folder is refused with
 * {@link duplicateIdError}, naming them, so nothing is read from or written to a
 * folder other than the one the user meant. The cost is one `readFile` per
 * environment folder per resolve; there is no cache (the handle caches nothing).
 *
 * Never falls back to interpreting the identifier as a folder name: doing so
 * could address — or create — an unintended folder.
 */
export async function resolveEnvFolder(workspacePath: string, envId: string): Promise<string> {
  const folders = await readEnvFolderNames(workspacePath)
  const holders = (
    await Promise.all(
      folders.map(async (folder) => {
        try {
          const env = await readEnvFile(envConfigPath(workspacePath, folder))
          return env.id === envId ? folder : null
        } catch {
          return null // Skip folders without a readable config.json.
        }
      })
    )
  ).filter((folder): folder is string => folder !== null)

  if (holders.length === 1) return holders[0] as string
  if (holders.length > 1) throw duplicateIdError({ id: envId, folders: [...holders].sort() })
  throw new CoreError(
    'ENVIRONMENT_NOT_FOUND',
    `No environment with id "${envId}" exists in this workspace.`,
    { environmentId: envId }
  )
}

/** An environment id held by more than one folder, with those folders (sorted). */
export interface DuplicateEnvironmentId {
  id: string
  folders: string[]
}

/** Every id listed more than once, with the folders that hold it, in first-seen order. */
export function findDuplicateEnvironmentIds(
  environments: ReadonlyArray<{ id: string; folder: string }>
): DuplicateEnvironmentId[] {
  const byId = new Map<string, string[]>()
  for (const env of environments) byId.set(env.id, [...(byId.get(env.id) ?? []), env.folder])
  return [...byId.entries()]
    .filter(([, folders]) => folders.length > 1)
    .map(([id, folders]) => ({ id, folders: [...folders].sort() }))
}

/**
 * The refusal of an operation on an id that several folders hold. A
 * `WORKSPACE_INVALID` (CLI exit 4, like an unreadable environment) whose message
 * leads with the `ENVIRONMENT_ID_DUPLICATE` token, which the renderer maps — custom
 * properties do not survive IPC.
 */
function duplicateIdError(duplicate: DuplicateEnvironmentId): CoreError {
  const names = duplicate.folders.map((f) => `"${f}"`)
  const list = `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
  return new CoreError(
    'WORKSPACE_INVALID',
    `ENVIRONMENT_ID_DUPLICATE: the environment folders ${list} share the id "${duplicate.id}". ` +
      `Give each of them its own id in its config.json.`,
    { environmentId: duplicate.id, folders: duplicate.folders }
  )
}

/**
 * Create a new environment: derive its folder from the name the user typed,
 * reject an empty derivation or a taken folder (§6.3), generate a fresh opaque
 * identifier, and write the configuration file.
 *
 * The identifier is opaque and never becomes a path segment, so it carries no
 * meaning and is never parsed — a legacy slug-shaped one is as valid as this.
 */
export async function createEnvironmentFile(
  workspacePath: string,
  name: string,
  variables: Record<string, string | null> = {}
): Promise<Environment> {
  const folder = deriveFolderOrThrow(name)
  for (const leftover of await assertFolderAvailable(workspacePath, folder)) {
    await reclaimLeftoverFolder(workspacePath, leftover)
  }

  const env: Environment = { id: randomUUID(), name, variables, folder }
  await fs.mkdir(resolveInsideWorkspace(workspacePath, envFolderPath(workspacePath, folder)), {
    recursive: true
  })
  await writeEnvFile(workspacePath, env)
  return env
}

/**
 * Rename an environment (§6.4): renames the folder, then writes the new display
 * name. The identifier is untouched, so the personal workspace state never has to
 * be re-pointed and an active environment stays active. Because the folder moves
 * as a unit, its machine-local `.state/` (cookie jar, local value overrides) moves
 * with it — there is no cascade and no window in which it is orphaned.
 *
 * The folder rename runs **first**: if it fails (permissions, a lock held by
 * another process) the display name is not written either, so the environment is
 * left exactly as it was (§7.2).
 */
export async function renameEnvironment(
  workspacePath: string,
  envId: string,
  newName: string
): Promise<Environment> {
  const currentFolder = await resolveEnvFolder(workspacePath, envId)
  const nextFolder = deriveFolderOrThrow(newName)
  for (const leftover of await assertFolderAvailable(workspacePath, nextFolder, currentFolder)) {
    await reclaimLeftoverFolder(workspacePath, leftover)
  }

  if (nextFolder.toLowerCase() !== currentFolder.toLowerCase()) {
    // Retried through a transient lock (an indexer or AV holding a file inside
    // the folder) like every other workspace rename (ISS-0175).
    await renameWithRetry(
      resolveInsideWorkspace(workspacePath, envFolderPath(workspacePath, currentFolder)),
      resolveInsideWorkspace(workspacePath, envFolderPath(workspacePath, nextFolder))
    )
  }

  const landedFolder =
    nextFolder.toLowerCase() === currentFolder.toLowerCase() ? currentFolder : nextFolder
  const existing = await readEnvFile(envConfigPath(workspacePath, landedFolder))
  const renamed: Environment = { ...existing, name: newName, folder: landedFolder }
  await writeEnvFile(workspacePath, renamed)
  return renamed
}

/**
 * Duplicate an environment (§6.5): behaves exactly as create, with the source's
 * variables map as the initial one. Plain values, `enc:` ciphertext and
 * needs-value entries all copy verbatim — a secret's AEAD associated data is the
 * variable name rather than the environment, so ciphertext keeps decrypting after
 * the copy. Machine-local state is **not** copied: it is personal to one machine
 * and excluded from version control, while duplicating is a gesture on the shared
 * artifact.
 */
export async function duplicateEnvironment(
  workspacePath: string,
  sourceEnvId: string,
  newName: string
): Promise<Environment> {
  const sourceFolder = await resolveEnvFolder(workspacePath, sourceEnvId)
  const source = await readEnvFile(envConfigPath(workspacePath, sourceFolder))
  return createEnvironmentFile(workspacePath, newName, { ...source.variables })
}

/**
 * List the folder names under `environments/`.
 * Lightweight: a `readdir` + `stat` per entry, without reading each `config.json`.
 * Returns `[]` when the directory is absent.
 */
export async function listEnvironmentFolders(workspacePath: string): Promise<string[]> {
  const dir = envDirPath(workspacePath)
  let entries: string[]
  try {
    entries = await fs.readdir(dir)
  } catch {
    return []
  }
  const ids: string[] = []
  for (const entry of entries) {
    try {
      const stat = await fs.stat(envFolderPath(workspacePath, entry))
      if (stat.isDirectory()) ids.push(entry)
    } catch {
      // Skip unreadable entries.
    }
  }
  return ids
}

/**
 * List every environment with a readable `config.json`, each carrying the folder
 * it was found in so a caller can resolve its paths without a second lookup.
 * Folders without a valid config (in-progress edits, unrelated content) are
 * skipped. Returns `[]` when the `environments/` directory is absent.
 *
 * **Display-name repair.** The folder is the environment's name and the
 * filesystem owns the truth, so a folder renamed by hand (or through a
 * version-control operation) *is* a rename. Because the derivation is
 * deterministic the divergence is detectable, and this is where it is detected:
 * the folder name becomes the display name and `config.json` is repaired to match,
 * so there is no window in which the file disagrees with the folder. The folder is
 * **never** renamed back — the product does not move a user's files (§6.8).
 *
 * The repair is best-effort: a write failure (read-only workspace, permissions) is
 * swallowed and the folder name is still what the caller sees.
 */
export async function listEnvironments(workspacePath: string): Promise<Environment[]> {
  return (await listEnvironmentsWithErrors(workspacePath)).environments
}

/** An environment folder whose `config.json` exists but cannot be read or parsed. */
export interface UnreadableEnvironment {
  folder: string
  /** Absolute path of the unreadable `config.json`. */
  file: string
  reason: string
}

/**
 * {@link listEnvironments}, also reporting the folders whose `config.json`
 * exists but cannot be read — so a caller can say "could not be read" instead of
 * letting the environment look absent. A folder with no `config.json` at all is
 * not an environment and is not reported. Same repair rule as the plain listing.
 *
 * `duplicates` names every id that more than one folder holds (a folder copied by
 * hand). Both folders stay listed — they are two folders on disk — but every
 * operation by that id is refused ({@link resolveEnvFolder}) until one of them is
 * given its own id (ISS-0198).
 */
export async function listEnvironmentsWithErrors(workspacePath: string): Promise<{
  environments: Environment[]
  unreadable: UnreadableEnvironment[]
  duplicates: DuplicateEnvironmentId[]
}> {
  const envs: Environment[] = []
  const unreadable: UnreadableEnvironment[] = []
  const withoutConfig: string[] = []
  for (const folder of await readEnvFolderNames(workspacePath)) {
    let env: Environment
    const file = envConfigPath(workspacePath, folder)
    try {
      env = await readEnvFile(file)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        unreadable.push({ folder, file, reason: describeError(err) })
      } else {
        withoutConfig.push(folder)
      }
      continue // Skip folders without a readable config.json.
    }
    // Compare case-insensitively and repair to the folder verbatim: the
    // derivation lowercases, so a hand-created `Staging/` folder would otherwise
    // be "repaired" on every single read. A name equal to the folder is the
    // repair's fixed point even when the folder is not in derived form
    // (`prod_eu`, `qa.v2`, `My Env`), so it is never rewritten again.
    if (env.name !== folder && deriveEnvFolderName(env.name) !== folder.toLowerCase()) {
      env = { ...env, name: folder }
      await writeEnvFile(workspacePath, env).catch(() => undefined)
    }
    envs.push(env)
  }
  // After the scan: the owner lookup needs every listed environment.
  for (const folder of withoutConfig) {
    await adoptPulledRenameState(workspacePath, folder, envs)
  }
  return { environments: envs, unreadable, duplicates: findDuplicateEnvironmentIds(envs) }
}

/** File of the cookie jar inside `.state/`; the only state file that records its environment id. */
const ENV_COOKIES_FILE = 'cookies.json'

/**
 * Carry the `.state/` a pulled rename left behind to the environment it belongs
 * to (ISS-0199). Version control moves the tracked `config.json` to the new
 * folder and leaves the ignored `.state/` in the old one, which is then a
 * leftover (see {@link classifyEnvFolder}); the cookie jar and the local values
 * resolve by id, so they would read the new, state-less folder.
 *
 * Moves only when every link is proven: the folder holds nothing but a real
 * `.state/` directory (never a link: one can be committed despite the
 * directory-only ignore, and moving it would point the environment's state
 * elsewhere), with a regular `cookies.json` whose `environmentId` is the id of
 * **exactly one** listed environment, whose folder has no `.state/` at all.
 * Then one {@link renameWithRetry} moves it, exactly what an in-app rename does,
 * and the emptied folder is removed. In every other case nothing is touched.
 *
 * Best-effort, like the display-name repair: any failure (a concurrent listing
 * that moved it first, a target that appeared meanwhile, permissions) leaves
 * both folders as they are and never fails the listing. Leaving it loses
 * nothing: the state stays where it was.
 */
async function adoptPulledRenameState(
  workspacePath: string,
  folder: string,
  envs: Environment[]
): Promise<void> {
  try {
    const dir = resolveInsideWorkspace(workspacePath, envFolderPath(workspacePath, folder))
    const entries = await fs.readdir(dir)
    if (entries.length !== 1 || entries[0] !== ENV_STATE_DIR) return
    const state = join(dir, ENV_STATE_DIR)
    if (!(await fs.lstat(state)).isDirectory()) return
    const jarFile = join(state, ENV_COOKIES_FILE)
    if (!(await fs.lstat(jarFile)).isFile()) return
    const jar: unknown = JSON.parse(await fs.readFile(jarFile, 'utf-8'))
    const id =
      jar && typeof jar === 'object' && !Array.isArray(jar)
        ? (jar as { environmentId?: unknown }).environmentId
        : undefined
    if (typeof id !== 'string' || id === '') return
    const owners = envs.filter((e) => e.id === id)
    if (owners.length !== 1) return
    const target = join(
      resolveInsideWorkspace(workspacePath, envFolderPath(workspacePath, owners[0].folder)),
      ENV_STATE_DIR
    )
    try {
      await fs.lstat(target)
      return // The environment already has its own state here: leave both.
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return
    }
    await renameWithRetry(state, target)
    await fs.rmdir(dir).catch(() => undefined)
  } catch {
    // Best-effort: the leftover stays as it was.
  }
}

/**
 * Remove an environment's whole folder, including its `.state/` (cookies, local
 * values). The identifier is resolved to a folder first, so a stale identifier
 * surfaces as `ENVIRONMENT_NOT_FOUND` rather than silently removing nothing —
 * or, worse, a folder that merely happens to be named after it (§6.10).
 */
export async function deleteEnvironment(workspacePath: string, envId: string): Promise<void> {
  const folderName = await resolveEnvFolder(workspacePath, envId)
  const folder = resolveInsideWorkspace(workspacePath, envFolderPath(workspacePath, folderName))
  await fs.rm(folder, { recursive: true, force: true })
}

/**
 * Persist an environment's `config.json` with the concurrent-edit merge
 * (REQ-0076/0079). The renderer only manages plain `variables`; on-disk
 * secret-shaped entries (`enc:`/`null`) keep their authoritative disk value and
 * are never round-tripped as ciphertext through the editor. A plain value
 * claiming the reserved `enc:` prefix is rejected; a `$`-prefixed name is rejected
 * (reserved for system dynamic variables, REQ-0087).
 *
 * The map is written in the renderer's key order (a reorder persists). The saver
 * only owns the variables it actually changed relative to its pre-edit `baseline`;
 * variables it did not touch keep their current on-disk value, so a concurrent
 * editor's change to a *different* variable is never clobbered. Without a baseline
 * every plain entry is treated as changed → last-writer-wins. Secrets present on
 * disk but absent from the payload are appended so secret material is never dropped.
 */
export async function saveEnvironment(
  workspacePath: string,
  env: Environment,
  baseline?: Record<string, string | null>
): Promise<void> {
  // The target folder is resolved from the opaque id, never from the caller's
  // `folder` — a renderer payload must not be able to redirect the write, and the
  // folder may have changed since the editor loaded it (§6.10, resolve close to
  // the write).
  const folder = await resolveEnvFolder(workspacePath, env.id)

  // Variable names are arbitrary, so every map here has no prototype and every
  // membership test is own-property: a variable named `constructor`, `toString`
  // or `__proto__` is an ordinary name, never an inherited member.
  const disk: Record<string, string | null> = Object.create(null)
  const secretShaped: Record<string, string | null> = Object.create(null)
  try {
    const existing = await readEnvFile(envConfigPath(workspacePath, folder))
    for (const [name, value] of Object.entries(existing.variables)) {
      disk[name] = value
      if (value === null || isEncryptedValue(value)) secretShaped[name] = value
    }
  } catch {
    // New environment or unreadable — nothing to preserve.
  }

  const changedBySaver = (name: string, value: string | null): boolean =>
    !baseline || !Object.hasOwn(baseline, name) || baseline[name] !== value

  const variables: Record<string, string | null> = Object.create(null)
  for (const [name, value] of Object.entries(env.variables)) {
    if (isReservedVariableName(name)) {
      throw new CoreError(
        'RESERVED_VARIABLE_NAME',
        `env:save — variable name "${name}" begins with "$", which is reserved for system dynamic variables.`
      )
    }
    if (Object.hasOwn(secretShaped, name)) {
      variables[name] = secretShaped[name] // authoritative disk value at the renderer's position
      continue
    }
    if (value !== null && isEncryptedValue(value)) {
      throw new Error(
        `env:save — value for "${name}" starts with "enc:", which is reserved for encrypted secrets.`
      )
    }
    if (changedBySaver(name, value)) {
      if (value === null) continue // needs-value with no on-disk secret: nothing to persist
      variables[name] = value
    } else if (Object.hasOwn(disk, name)) {
      if (disk[name] !== null) variables[name] = disk[name]
    } else if (value !== null) {
      variables[name] = value
    }
  }

  for (const [name, value] of Object.entries(disk)) {
    if (Object.hasOwn(variables, name) || Object.hasOwn(env.variables, name)) continue
    const isSecret = value === null || isEncryptedValue(value)
    if (isSecret) {
      variables[name] = value
      continue
    }
    if (baseline && Object.hasOwn(baseline, name)) continue // saver deleted it
    variables[name] = value // concurrently added elsewhere
  }

  await writeEnvFile(workspacePath, { id: env.id, name: env.name, variables, folder })
}
