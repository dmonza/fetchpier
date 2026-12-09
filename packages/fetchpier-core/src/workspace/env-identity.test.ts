import { afterEach, describe, expect, it, vi } from 'vitest'
import { promises as fs, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createEnvironmentFile,
  deleteEnvironment,
  duplicateEnvironment,
  listEnvironments,
  listEnvironmentsWithErrors,
  readEnvFile,
  renameEnvironment,
  resolveEnvFolder,
  saveEnvironment,
  writeEnvFile
} from './environments'
import { captureFromResponse, getMatchingCookies } from '../requests/cookie-jar'
import { readLocalValues, writeLocalValues } from '../secrets/local-values'
import { MAX_ENV_FOLDER_NAME } from '@shared/lib/env-folder-name'

const dirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function newWorkspace(): string {
  const d = mkdtempSync(join(tmpdir(), 'fp-env-identity-'))
  dirs.push(d)
  return d
}

/** Write a `config.json` by hand — the shape a workspace has on disk. */
async function seed(
  ws: string,
  folder: string,
  config: { id: string; name: string; variables?: Record<string, string | null> }
): Promise<void> {
  const dir = join(ws, 'environments', folder)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(
    join(dir, 'config.json'),
    JSON.stringify({ variables: {}, ...config }, null, 2)
  )
}

const configOf = (ws: string, folder: string): string =>
  join(ws, 'environments', folder, 'config.json')

const folderExists = async (ws: string, folder: string): Promise<boolean> =>
  fs
    .access(join(ws, 'environments', folder))
    .then(() => true)
    .catch(() => false)

// ── CA-01 / CA-06 — creation ────────────────────────────────────────────────

describe('createEnvironmentFile — opaque id, derived folder (CA-01, CA-06)', () => {
  it('creates the derived folder, stores the typed name verbatim, and generates an opaque id', async () => {
    const ws = newWorkspace()
    const env = await createEnvironmentFile(ws, 'Producción')

    expect(env.folder).toBe('produccion')
    expect(env.name).toBe('Producción')
    expect(env.id).not.toBe('produccion')
    expect(env.id.length).toBeGreaterThan(0)

    const onDisk = JSON.parse(await fs.readFile(configOf(ws, 'produccion'), 'utf-8'))
    expect(onDisk.name).toBe('Producción')
    expect(onDisk.id).toBe(env.id)
  })

  it('never writes the folder name into config.json (§5.2 — no new field)', async () => {
    const ws = newWorkspace()
    await createEnvironmentFile(ws, 'Staging', { a: '1' })
    const onDisk = JSON.parse(await fs.readFile(configOf(ws, 'staging'), 'utf-8'))
    expect(Object.keys(onDisk).sort()).toEqual(['id', 'name', 'variables'])
  })

  it('rejects a name that derives to nothing, writing nothing (CA-06)', async () => {
    const ws = newWorkspace()
    for (const name of ['本番', '!!!', '   ']) {
      await expect(createEnvironmentFile(ws, name)).rejects.toThrow(/ENVIRONMENT_NAME_EMPTY/)
    }
    // Nothing was written — not even the environments/ directory.
    expect(await fs.readdir(join(ws, 'environments')).catch(() => [])).toEqual([])
  })

  it('rejects a name whose folder is taken, naming the occupying environment (§6.3)', async () => {
    const ws = newWorkspace()
    await seed(ws, 'dev-qa', { id: 'x1', name: 'Dev QA' })
    await expect(createEnvironmentFile(ws, 'Dev / QA')).rejects.toThrow(
      /ENVIRONMENT_NAME_CONFLICT.*Dev QA/s
    )
  })

  it('compares the folder case-insensitively (§6.3, assumption: case-insensitive filesystems)', async () => {
    const ws = newWorkspace()
    await seed(ws, 'Staging', { id: 'x1', name: 'Staging' })
    await expect(createEnvironmentFile(ws, 'STAGING')).rejects.toThrow(/ENVIRONMENT_NAME_CONFLICT/)
  })

  it('never invents a disambiguated folder name (§6.3 — no timestamp fallback)', async () => {
    const ws = newWorkspace()
    await createEnvironmentFile(ws, 'Staging')
    await expect(createEnvironmentFile(ws, 'Staging')).rejects.toThrow(/ENVIRONMENT_NAME_CONFLICT/)
    expect(await fs.readdir(join(ws, 'environments'))).toEqual(['staging'])
  })

  it('caps the folder while keeping the display name at full length (CA-24)', async () => {
    const ws = newWorkspace()
    const typed = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo'

    const env = await createEnvironmentFile(ws, typed)

    expect(env.name).toBe(typed) // display name untruncated
    expect(env.folder.length).toBeLessThanOrEqual(MAX_ENV_FOLDER_NAME)
    expect(env.folder.endsWith('-')).toBe(false) // cut at a whole word
    expect(await fs.readdir(join(ws, 'environments'))).toEqual([env.folder])
  })

  it('allows two different names that derive to different folders', async () => {
    const ws = newWorkspace()
    const a = await createEnvironmentFile(ws, 'Staging')
    const b = await createEnvironmentFile(ws, 'Staging 2')
    expect([a.folder, b.folder]).toEqual(['staging', 'staging-2'])
    expect(a.id).not.toBe(b.id)
  })
})

// ── CA-02 / CA-20 — listing, no migration, hand-renamed folders ─────────────

describe('listEnvironments — folder in hand, no migration (CA-02, CA-20)', () => {
  it('lists a legacy environment verbatim and leaves its config.json byte-identical (CA-02)', async () => {
    const ws = newWorkspace()
    await seed(ws, 'default', { id: 'default', name: 'default', variables: { baseUrl: 'x' } })
    const before = await fs.readFile(configOf(ws, 'default'))

    const envs = await listEnvironments(ws)

    expect(envs).toHaveLength(1)
    expect(envs[0]).toMatchObject({ id: 'default', folder: 'default', name: 'default' })
    expect(await fs.readFile(configOf(ws, 'default'))).toEqual(before)
  })

  it('reads a folder renamed outside the product as it finds it (CA-20)', async () => {
    const ws = newWorkspace()
    await seed(ws, 'staging', { id: 'op4que', name: 'Staging', variables: { a: '1' } })
    // The user renames the folder by hand while the product is closed.
    await fs.rename(join(ws, 'environments', 'staging'), join(ws, 'environments', 'preprod'))

    const envs = await listEnvironments(ws)

    expect(envs).toHaveLength(1)
    expect(envs[0].id).toBe('op4que')
    expect(envs[0].folder).toBe('preprod')
    expect(envs[0].variables).toEqual({ a: '1' })
    // The folder is never renamed back (§6.8).
    expect(await folderExists(ws, 'preprod')).toBe(true)
    expect(await folderExists(ws, 'staging')).toBe(false)
  })

  it('repairs the stored display name when it no longer matches the folder (owner decision Q1)', async () => {
    const ws = newWorkspace()
    await seed(ws, 'staging', { id: 'op4que', name: 'Staging' })
    await fs.rename(join(ws, 'environments', 'staging'), join(ws, 'environments', 'preprod'))

    const envs = await listEnvironments(ws)

    expect(envs[0].name).toBe('preprod')
    const onDisk = JSON.parse(await fs.readFile(configOf(ws, 'preprod'), 'utf-8'))
    expect(onDisk.name).toBe('preprod')
    expect(onDisk.id).toBe('op4que') // the identifier is still never touched
  })

  it('is idempotent — a repaired environment is not rewritten on the next list', async () => {
    const ws = newWorkspace()
    await seed(ws, 'staging', { id: 'op4que', name: 'Staging' })
    await fs.rename(join(ws, 'environments', 'staging'), join(ws, 'environments', 'preprod'))
    await listEnvironments(ws)
    const after = await fs.readFile(configOf(ws, 'preprod'))

    await listEnvironments(ws)

    expect(await fs.readFile(configOf(ws, 'preprod'))).toEqual(after)
  })

  // WSP-04: a folder made by hand need not be in derived form (`_`, `.`, a
  // space). Once its name equals the folder there is nothing left to repair.
  it.each([['prod_eu'], ['qa.v2'], ['My Env']])(
    'never rewrites a hand-made folder "%s" whose name already equals it',
    async (folder) => {
      const ws = newWorkspace()
      await seed(ws, folder, { id: 'x1', name: folder })
      const rename = vi.spyOn(fs, 'rename')

      const first = await listEnvironments(ws)
      await listEnvironments(ws)

      expect(first[0].name).toBe(folder)
      expect(rename).not.toHaveBeenCalled()
    }
  )

  it('repairs a hand-renamed, non-derived folder once and then leaves it alone', async () => {
    const ws = newWorkspace()
    await seed(ws, 'prod_eu', { id: 'x1', name: 'Staging' })
    const rename = vi.spyOn(fs, 'rename')

    await listEnvironments(ws)
    expect(rename).toHaveBeenCalledTimes(1)
    expect(JSON.parse(await fs.readFile(configOf(ws, 'prod_eu'), 'utf-8')).name).toBe('prod_eu')

    await listEnvironments(ws)
    await listEnvironments(ws)
    expect(rename).toHaveBeenCalledTimes(1)
  })

  it('does not repair a display name that merely carries characters the folder cannot hold', async () => {
    const ws = newWorkspace()
    await seed(ws, 'produccion', { id: 'x1', name: 'Producción' })
    const before = await fs.readFile(configOf(ws, 'produccion'))

    const envs = await listEnvironments(ws)

    expect(envs[0].name).toBe('Producción')
    expect(await fs.readFile(configOf(ws, 'produccion'))).toEqual(before)
  })

  it('still lists when the repair write fails (best-effort, read-only workspace)', async () => {
    const ws = newWorkspace()
    await seed(ws, 'staging', { id: 'op4que', name: 'Staging' })
    await fs.rename(join(ws, 'environments', 'staging'), join(ws, 'environments', 'preprod'))
    vi.spyOn(fs, 'rename').mockRejectedValue(new Error('EROFS'))
    vi.spyOn(fs, 'writeFile').mockRejectedValue(new Error('EROFS'))

    const envs = await listEnvironments(ws)

    expect(envs[0]).toMatchObject({ id: 'op4que', folder: 'preprod', name: 'preprod' })
  })
})

// ── §6.10 — identifier resolution ───────────────────────────────────────────

describe('resolveEnvFolder (§6.10)', () => {
  it('resolves an opaque id to the folder that holds it', async () => {
    const ws = newWorkspace()
    await seed(ws, 'produccion', { id: 'op4que', name: 'Producción' })
    expect(await resolveEnvFolder(ws, 'op4que')).toBe('produccion')
  })

  it('resolves a legacy id whose folder has the same name', async () => {
    const ws = newWorkspace()
    await seed(ws, 'default', { id: 'default', name: 'default' })
    expect(await resolveEnvFolder(ws, 'default')).toBe('default')
  })

  it('never falls back to treating the identifier as a folder name', async () => {
    const ws = newWorkspace()
    // A folder literally named after the id, but holding a *different* id.
    await seed(ws, 'op4que', { id: 'somethingelse', name: 'op4que' })
    await expect(resolveEnvFolder(ws, 'op4que')).rejects.toMatchObject({
      code: 'ENVIRONMENT_NOT_FOUND'
    })
  })

  it('fails with a distinct not-found naming the identifier', async () => {
    const ws = newWorkspace()
    await seed(ws, 'dev', { id: 'x1', name: 'dev' })
    await expect(resolveEnvFolder(ws, 'ghost')).rejects.toMatchObject({
      code: 'ENVIRONMENT_NOT_FOUND'
    })
    await expect(resolveEnvFolder(ws, 'ghost')).rejects.toThrow(/ghost/)
  })

  it('rejects an identifier shaped like a path escape without touching the filesystem', async () => {
    const ws = newWorkspace()
    await expect(resolveEnvFolder(ws, '../../etc')).rejects.toMatchObject({
      code: 'ENVIRONMENT_NOT_FOUND'
    })
  })
})

describe('resolveEnvFolder — bounded I/O on the send hot path (§11)', () => {
  // Every folder is read once so a second holder of the id is seen (ISS-0198): the
  // bound is one config.json per environment folder, for a legacy id as well.
  it('reads at most one config.json per environment for a legacy id named like its folder', async () => {
    const ws = newWorkspace()
    for (let i = 0; i < 40; i++) await seed(ws, `env-${i}`, { id: `env-${i}`, name: `env-${i}` })
    const readFile = vi.spyOn(fs, 'readFile')

    expect(await resolveEnvFolder(ws, 'env-39')).toBe('env-39')

    expect(readFile.mock.calls.length).toBeLessThanOrEqual(40)
  })

  it('reads at most one config.json per environment when scanning for an opaque id', async () => {
    const ws = newWorkspace()
    for (let i = 0; i < 40; i++) await seed(ws, `env-${i}`, { id: `op4que-${i}`, name: `env-${i}` })
    const readFile = vi.spyOn(fs, 'readFile')

    await resolveEnvFolder(ws, 'op4que-39')

    expect(readFile.mock.calls.length).toBeLessThanOrEqual(40)
  })
})

// ── ISS-0198 — two folders sharing an id (a folder copied by hand) ──────────

describe('environment folders sharing an id (ISS-0198)', () => {
  const DUPLICATE = /^ENVIRONMENT_ID_DUPLICATE: .*"dev" and "dev-copy".*"dev"/

  /** The issue's example: a legacy `dev` folder copied to `dev-copy` in the file manager. */
  async function copiedLegacy(ws: string): Promise<void> {
    await seed(ws, 'dev', { id: 'dev', name: 'dev', variables: { a: '1' } })
    await seed(ws, 'dev-copy', { id: 'dev', name: 'dev-copy', variables: { a: '1' } })
  }

  it('lists both folders and reports the shared id with the folders that hold it', async () => {
    const ws = newWorkspace()
    await copiedLegacy(ws)
    await seed(ws, 'prod', { id: 'p1', name: 'prod' })

    const { environments, duplicates } = await listEnvironmentsWithErrors(ws)

    expect(environments.map((e) => e.folder).sort()).toEqual(['dev', 'dev-copy', 'prod'])
    expect(duplicates).toEqual([{ id: 'dev', folders: ['dev', 'dev-copy'] }])
  })

  it('reports no duplicates when every id is held once', async () => {
    const ws = newWorkspace()
    await seed(ws, 'dev', { id: 'd1', name: 'dev' })
    await seed(ws, 'prod', { id: 'p1', name: 'prod' })
    expect((await listEnvironmentsWithErrors(ws)).duplicates).toEqual([])
  })

  it('refuses a legacy id held by its own folder and by a copy, naming both folders', async () => {
    const ws = newWorkspace()
    await copiedLegacy(ws)
    const err = await resolveEnvFolder(ws, 'dev').catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'WORKSPACE_INVALID' })
    expect((err as Error).message).toMatch(DUPLICATE)
  })

  it('refuses an opaque id held by two folders', async () => {
    const ws = newWorkspace()
    const env = await createEnvironmentFile(ws, 'staging')
    await seed(ws, 'staging-copy', { id: env.id, name: 'staging-copy' })
    await expect(resolveEnvFolder(ws, env.id)).rejects.toThrow(
      /^ENVIRONMENT_ID_DUPLICATE: .*"staging" and "staging-copy"/
    )
  })

  it('refuses to save the copy on screen and leaves both config.json byte-identical', async () => {
    const ws = newWorkspace()
    await copiedLegacy(ws)
    const before = [
      await fs.readFile(configOf(ws, 'dev'), 'utf-8'),
      await fs.readFile(configOf(ws, 'dev-copy'), 'utf-8')
    ]

    await expect(
      saveEnvironment(ws, {
        id: 'dev',
        name: 'dev-copy',
        folder: 'dev-copy',
        variables: { a: 'edited-in-copy' }
      })
    ).rejects.toThrow(DUPLICATE)

    expect(await fs.readFile(configOf(ws, 'dev'), 'utf-8')).toBe(before[0])
    expect(await fs.readFile(configOf(ws, 'dev-copy'), 'utf-8')).toBe(before[1])
  })

  it('refuses rename, duplicate and delete by the shared id, touching no folder', async () => {
    const ws = newWorkspace()
    await copiedLegacy(ws)
    await expect(renameEnvironment(ws, 'dev', 'qa')).rejects.toThrow(DUPLICATE)
    await expect(duplicateEnvironment(ws, 'dev', 'qa')).rejects.toThrow(DUPLICATE)
    await expect(deleteEnvironment(ws, 'dev')).rejects.toThrow(DUPLICATE)
    expect(await folderExists(ws, 'dev')).toBe(true)
    expect(await folderExists(ws, 'dev-copy')).toBe(true)
    expect(await folderExists(ws, 'qa')).toBe(false)
  })

  it('refuses to write the cookie jar or the local values of the shared id', async () => {
    const ws = newWorkspace()
    await copiedLegacy(ws)
    await expect(
      writeLocalValues(ws, 'dev', { version: 1, variables: { a: 'local' } })
    ).rejects.toThrow(DUPLICATE)
    await expect(
      captureFromResponse(ws, 'dev', 'https://api.example.com/', ['sid=1; Path=/'])
    ).rejects.toThrow(DUPLICATE)
    for (const folder of ['dev', 'dev-copy']) {
      expect(await folderExists(ws, join(folder, '.state'))).toBe(false)
    }
  })

  it('resolves again once one of the folders is given its own id', async () => {
    const ws = newWorkspace()
    await copiedLegacy(ws)
    await seed(ws, 'dev-copy', { id: 'dev-copy', name: 'dev-copy' })
    expect(await resolveEnvFolder(ws, 'dev')).toBe('dev')
    expect((await listEnvironmentsWithErrors(ws)).duplicates).toEqual([])
  })
})

// ── CA-03 / CA-07 — rename ──────────────────────────────────────────────────

describe('renameEnvironment (CA-03, CA-07, §6.4, §7.2)', () => {
  it('renames the folder, updates the display name and keeps the identifier (CA-03)', async () => {
    const ws = newWorkspace()
    await seed(ws, 'staging', { id: 'X', name: 'Staging', variables: { a: '1' } })

    const renamed = await renameEnvironment(ws, 'X', 'Producción')

    expect(renamed).toMatchObject({ id: 'X', name: 'Producción', folder: 'produccion' })
    expect(await folderExists(ws, 'staging')).toBe(false)
    const onDisk = JSON.parse(await fs.readFile(configOf(ws, 'produccion'), 'utf-8'))
    expect(onDisk).toEqual({ id: 'X', name: 'Producción', variables: { a: '1' } })
  })

  it('moves the machine-local state with the folder (CA-03)', async () => {
    const ws = newWorkspace()
    await seed(ws, 'staging', { id: 'X', name: 'Staging' })
    const state = join(ws, 'environments', 'staging', '.state')
    await fs.mkdir(state, { recursive: true })
    await fs.writeFile(join(state, 'cookies.json'), '{"cookies":[{"name":"sid"}]}')
    await fs.writeFile(join(state, 'localvalues.json'), '{"version":1,"variables":{"a":"local"}}')

    await renameEnvironment(ws, 'X', 'Producción')

    const moved = join(ws, 'environments', 'produccion', '.state')
    expect(await fs.readFile(join(moved, 'cookies.json'), 'utf-8')).toContain('sid')
    expect(await fs.readFile(join(moved, 'localvalues.json'), 'utf-8')).toContain('local')
  })

  it('accepts a name that derives to the folder it already occupies, updating only the display name (CA-07)', async () => {
    const ws = newWorkspace()
    await seed(ws, 'staging', { id: 'X', name: 'Staging' })

    const renamed = await renameEnvironment(ws, 'X', 'Staging!')

    expect(renamed).toMatchObject({ folder: 'staging', name: 'Staging!' })
    expect(await folderExists(ws, 'staging')).toBe(true)
  })

  it('rejects a colliding name, leaving both folders untouched (CA-05)', async () => {
    const ws = newWorkspace()
    await seed(ws, 'dev-qa', { id: 'A', name: 'Dev QA' })
    await seed(ws, 'staging', { id: 'B', name: 'Staging' })

    await expect(renameEnvironment(ws, 'B', 'Dev QA')).rejects.toThrow(/ENVIRONMENT_NAME_CONFLICT/)

    expect(await folderExists(ws, 'dev-qa')).toBe(true)
    expect(await folderExists(ws, 'staging')).toBe(true)
    const onDisk = JSON.parse(await fs.readFile(configOf(ws, 'staging'), 'utf-8'))
    expect(onDisk.name).toBe('Staging')
  })

  it('rejects a name that derives to nothing, writing nothing', async () => {
    const ws = newWorkspace()
    await seed(ws, 'staging', { id: 'X', name: 'Staging' })
    await expect(renameEnvironment(ws, 'X', '!!!')).rejects.toThrow(/ENVIRONMENT_NAME_EMPTY/)
    const onDisk = JSON.parse(await fs.readFile(configOf(ws, 'staging'), 'utf-8'))
    expect(onDisk.name).toBe('Staging')
  })

  it('does not write the display name when the folder rename fails (§7.2)', async () => {
    const ws = newWorkspace()
    await seed(ws, 'staging', { id: 'X', name: 'Staging' })
    vi.spyOn(fs, 'rename').mockRejectedValue(new Error('EPERM: locked by another process'))

    await expect(renameEnvironment(ws, 'X', 'Producción')).rejects.toThrow(/EPERM/)

    const onDisk = JSON.parse(await fs.readFile(configOf(ws, 'staging'), 'utf-8'))
    expect(onDisk.name).toBe('Staging')
  })

  // ISS-0175 — the folder rename shares the workspace's retrying rename: a lock
  // that clears within the backoff no longer fails the rename.
  it('retries the folder rename through a transient lock (ISS-0175)', async () => {
    const ws = newWorkspace()
    await seed(ws, 'staging', { id: 'X', name: 'Staging' })
    const transient = Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(transient)

    const renamed = await renameEnvironment(ws, 'X', 'Producción')

    expect(renamed.folder).toBe('produccion')
    expect(await folderExists(ws, 'staging')).toBe(false)
    const firstFolderRename = rename.mock.calls.filter(([from]) =>
      String(from).endsWith(join('environments', 'staging'))
    )
    expect(firstFolderRename).toHaveLength(2)
    const onDisk = JSON.parse(await fs.readFile(configOf(ws, 'produccion'), 'utf-8'))
    expect(onDisk.name).toBe('Producción')
  })

  it('fails with not-found for an identifier no folder holds', async () => {
    const ws = newWorkspace()
    await expect(renameEnvironment(ws, 'ghost', 'X')).rejects.toMatchObject({
      code: 'ENVIRONMENT_NOT_FOUND'
    })
  })

  it('keeps a legacy identifier verbatim (owner decision Q3 — no backfill)', async () => {
    const ws = newWorkspace()
    await seed(ws, 'default', { id: 'default', name: 'default' })

    const renamed = await renameEnvironment(ws, 'default', 'Staging')

    expect(renamed.id).toBe('default')
    expect(renamed.folder).toBe('staging')
  })
})

// ── CA-08 — duplicate ───────────────────────────────────────────────────────

describe('duplicateEnvironment (CA-08, §6.5)', () => {
  it('copies every kind of variable verbatim under a fresh identifier', async () => {
    const ws = newWorkspace()
    await seed(ws, 'staging', {
      id: 'X',
      name: 'Staging',
      variables: { plain: 'v', secret: 'enc:v1:abc', pending: null }
    })

    const copy = await duplicateEnvironment(ws, 'X', 'Staging-copy')

    expect(copy.id).not.toBe('X')
    expect(copy.folder).toBe('staging-copy')
    expect(copy.variables).toEqual({ plain: 'v', secret: 'enc:v1:abc', pending: null })
  })

  it('does not copy the machine-local state (CA-08)', async () => {
    const ws = newWorkspace()
    await seed(ws, 'staging', { id: 'X', name: 'Staging' })
    const state = join(ws, 'environments', 'staging', '.state')
    await fs.mkdir(state, { recursive: true })
    await fs.writeFile(join(state, 'cookies.json'), '{"cookies":[{"name":"sid"}]}')
    await fs.writeFile(join(state, 'localvalues.json'), '{"version":1,"variables":{"a":"local"}}')

    await duplicateEnvironment(ws, 'X', 'Staging-copy')

    expect(await folderExists(ws, join('staging-copy', '.state'))).toBe(false)
    expect(await fs.readdir(join(ws, 'environments', 'staging-copy'))).toEqual(['config.json'])
  })

  it('rejects a colliding copy name, writing nothing', async () => {
    const ws = newWorkspace()
    await seed(ws, 'staging', { id: 'X', name: 'Staging' })
    await seed(ws, 'staging-copy', { id: 'Y', name: 'Staging-copy' })

    await expect(duplicateEnvironment(ws, 'X', 'Staging copy')).rejects.toThrow(
      /ENVIRONMENT_NAME_CONFLICT/
    )
    expect((await fs.readdir(join(ws, 'environments'))).sort()).toEqual(['staging', 'staging-copy'])
  })

  it('fails with not-found for a source identifier no folder holds', async () => {
    const ws = newWorkspace()
    await expect(duplicateEnvironment(ws, 'ghost', 'X')).rejects.toMatchObject({
      code: 'ENVIRONMENT_NOT_FOUND'
    })
  })
})

// ── delete / write — resolution instead of id-as-path ────────────────────────

describe('deleteEnvironment resolves the identifier (§6.10)', () => {
  it('removes the folder that holds the identifier, not a folder named after it', async () => {
    const ws = newWorkspace()
    await seed(ws, 'produccion', { id: 'op4que', name: 'Producción' })
    await seed(ws, 'op4que', { id: 'decoy', name: 'op4que' })

    await deleteEnvironment(ws, 'op4que')

    expect(await folderExists(ws, 'produccion')).toBe(false)
    expect(await folderExists(ws, 'op4que')).toBe(true)
  })

  it('surfaces a not-found rather than silently doing nothing', async () => {
    const ws = newWorkspace()
    await expect(deleteEnvironment(ws, 'ghost')).rejects.toMatchObject({
      code: 'ENVIRONMENT_NOT_FOUND'
    })
  })
})

describe('writeEnvFile — folder-keyed, never identifier-keyed (§9.2 op-check 2)', () => {
  it('writes into the environment folder, ignoring the identifier', async () => {
    const ws = newWorkspace()
    await writeEnvFile(ws, {
      id: 'op4que',
      name: 'Producción',
      folder: 'produccion',
      variables: { a: '1' }
    })
    const back = await readEnvFile(configOf(ws, 'produccion'))
    expect(back).toEqual({
      id: 'op4que',
      name: 'Producción',
      folder: 'produccion',
      variables: { a: '1' }
    })
    expect(await folderExists(ws, 'op4que')).toBe(false)
  })

  it('rejects a folder that escapes the workspace', async () => {
    const ws = newWorkspace()
    await expect(
      writeEnvFile(ws, {
        id: 'x',
        name: 'legit',
        folder: '../../../../../../tmp/fp-evil',
        variables: {}
      })
    ).rejects.toThrow(/Unsafe|escapes workspace/i)
  })
})

// ── CA-19 / §6.10 — the state addressed by an identifier follows the folder ──

describe('machine-local state resolves through the identifier (CA-19, §6.10)', () => {
  it('writes the cookie jar inside the folder that holds the identifier', async () => {
    const ws = newWorkspace()
    await seed(ws, 'produccion', { id: 'op4que', name: 'Producción' })
    // A decoy folder literally named after the identifier: a path built from the
    // id instead of the resolved folder would land here.
    await seed(ws, 'op4que', { id: 'decoy', name: 'op4que' })

    await captureFromResponse(ws, 'op4que', 'https://api.example.com/login', ['sid=abc; Path=/'])

    const jar = join(ws, 'environments', 'produccion', '.state', 'cookies.json')
    expect(JSON.parse(await fs.readFile(jar, 'utf-8')).cookies[0].name).toBe('sid')
    expect(await folderExists(ws, join('op4que', '.state'))).toBe(false)
  })

  it('attaches and captures cookies at the new location after a rename (CA-19)', async () => {
    const ws = newWorkspace()
    await seed(ws, 'staging', { id: 'X', name: 'Staging' })
    await captureFromResponse(ws, 'X', 'https://api.example.com/login', ['sid=abc; Path=/'])

    await renameEnvironment(ws, 'X', 'Producción')

    // Same identifier, new folder — the jar moved with it and still matches.
    const matching = await getMatchingCookies(ws, 'X', 'https://api.example.com/orders')
    expect(matching.map((c) => c.name)).toEqual(['sid'])

    await captureFromResponse(ws, 'X', 'https://api.example.com/orders', ['tid=def; Path=/'])
    const jar = join(ws, 'environments', 'produccion', '.state', 'cookies.json')
    const names = JSON.parse(await fs.readFile(jar, 'utf-8')).cookies.map(
      (c: { name: string }) => c.name
    )
    expect(names.sort()).toEqual(['sid', 'tid'])
    expect(await folderExists(ws, 'staging')).toBe(false)
  })

  it('keeps the local value overrides addressable across a rename', async () => {
    const ws = newWorkspace()
    await seed(ws, 'staging', { id: 'X', name: 'Staging' })
    await writeLocalValues(ws, 'X', { version: 1, variables: { baseUrl: 'http://localhost' } })

    await renameEnvironment(ws, 'X', 'Producción')

    expect((await readLocalValues(ws, 'X')).variables).toEqual({
      baseUrl: 'http://localhost'
    })
    await expect(
      fs.access(join(ws, 'environments', 'produccion', '.state', 'localvalues.json'))
    ).resolves.toBeUndefined()
  })

  it('refuses to write the jar when the folder was renamed away mid-operation (§11)', async () => {
    const ws = newWorkspace()
    await seed(ws, 'staging', { id: 'X', name: 'Staging' })
    await captureFromResponse(ws, 'X', 'https://api.example.com/a', ['sid=abc; Path=/'])
    // The environment disappears between operations.
    await fs.rm(join(ws, 'environments', 'staging'), { recursive: true, force: true })

    await expect(
      captureFromResponse(ws, 'X', 'https://api.example.com/b', ['tid=def; Path=/'])
    ).rejects.toMatchObject({ code: 'ENVIRONMENT_NOT_FOUND' })

    // The path was never recreated behind the user's back.
    expect(await folderExists(ws, 'staging')).toBe(false)
  })
})

// ── ISS-0170 — a folder git left holding only the ignored .state/ ────────────

describe('leftover folder with only .state/ (ISS-0170, owner decision 1a 2c)', () => {
  const SET_ASIDE = join('.fetchpier', '.state', 'set-aside-environments')

  /** What git leaves after pulling a teammate's delete: the ignored state, no config. */
  async function seedLeftover(ws: string, folder: string): Promise<void> {
    const state = join(ws, 'environments', folder, '.state')
    await fs.mkdir(state, { recursive: true })
    await fs.writeFile(join(state, 'cookies.json'), '{"environmentId":"old","cookies":[]}')
    await fs.writeFile(join(state, 'localvalues.json'), '{"version":1,"variables":{"t":"x"}}')
  }

  async function setAsideFolders(ws: string): Promise<string[]> {
    return fs.readdir(join(ws, SET_ASIDE)).catch(() => [])
  }

  /** Assert exactly one set-aside copy of `folder` holding the leftover bytes verbatim. */
  async function expectSetAside(ws: string, folder: string): Promise<void> {
    const entries = await setAsideFolders(ws)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatch(new RegExp(`^${folder}-\\d{8}T\\d{9}Z-[0-9a-f]{8}$`))
    const dir = join(ws, SET_ASIDE, entries[0])
    expect(await fs.readFile(join(dir, 'cookies.json'), 'utf-8')).toBe(
      '{"environmentId":"old","cookies":[]}'
    )
    expect(await fs.readFile(join(dir, 'localvalues.json'), 'utf-8')).toBe(
      '{"version":1,"variables":{"t":"x"}}'
    )
  }

  it('lets create land on the leftover, setting its state aside instead of inheriting it', async () => {
    const ws = newWorkspace()
    await seedLeftover(ws, 'staging')

    const env = await createEnvironmentFile(ws, 'Staging')

    expect(env.folder).toBe('staging')
    expect(JSON.parse(await fs.readFile(configOf(ws, 'staging'), 'utf-8')).id).toBe(env.id)
    // The new environment starts with no machine-local state.
    expect(await folderExists(ws, join('staging', '.state'))).toBe(false)
    await expectSetAside(ws, 'staging')
    // The set-aside copy sits under a `.state/` segment (gitignored by default) and
    // is not an environment.
    expect(SET_ASIDE.split(/[\\/]/)).toContain('.state')
    expect((await listEnvironments(ws)).map((e) => e.folder)).toEqual(['staging'])
  })

  it('lets rename land on the leftover; the renamed environment keeps its own state', async () => {
    const ws = newWorkspace()
    await seed(ws, 'prod', { id: 'P', name: 'Prod' })
    const own = join(ws, 'environments', 'prod', '.state')
    await fs.mkdir(own, { recursive: true })
    await fs.writeFile(join(own, 'cookies.json'), 'mine')
    await seedLeftover(ws, 'staging')

    const renamed = await renameEnvironment(ws, 'P', 'staging')

    expect(renamed).toMatchObject({ id: 'P', folder: 'staging', name: 'staging' })
    expect(await folderExists(ws, 'prod')).toBe(false)
    expect(
      await fs.readFile(join(ws, 'environments', 'staging', '.state', 'cookies.json'), 'utf-8')
    ).toBe('mine')
    expect(
      await fs
        .access(join(ws, 'environments', 'staging', '.state', 'localvalues.json'))
        .then(() => true)
        .catch(() => false)
    ).toBe(false)
    await expectSetAside(ws, 'staging')
  })

  it('lets duplicate land on the leftover', async () => {
    const ws = newWorkspace()
    await seed(ws, 'dev', { id: 'D', name: 'Dev', variables: { a: '1' } })
    await seedLeftover(ws, 'staging')

    const copy = await duplicateEnvironment(ws, 'D', 'STAGING')

    expect(copy.folder).toBe('staging')
    expect(copy.variables).toEqual({ a: '1' })
    await expectSetAside(ws, 'staging')
  })

  it('matches the leftover case-insensitively and lands in the derived folder', async () => {
    const ws = newWorkspace()
    await seedLeftover(ws, 'Staging')

    const env = await createEnvironmentFile(ws, 'staging')

    expect(env.folder).toBe('staging')
    expect(await fs.readdir(join(ws, 'environments'))).toEqual(['staging'])
    await expectSetAside(ws, 'Staging')
  })

  it('reclaims an empty .state/ or an empty folder without setting anything aside', async () => {
    const ws = newWorkspace()
    await fs.mkdir(join(ws, 'environments', 'qa', '.state'), { recursive: true })
    await fs.mkdir(join(ws, 'environments', 'uat'), { recursive: true })

    await createEnvironmentFile(ws, 'QA')
    await createEnvironmentFile(ws, 'UAT')

    expect((await listEnvironments(ws)).map((e) => e.folder).sort()).toEqual(['qa', 'uat'])
    expect(await setAsideFolders(ws)).toEqual([])
  })

  it('keeps every set-aside copy when the same name is reclaimed twice', async () => {
    const ws = newWorkspace()
    await seedLeftover(ws, 'staging')
    const first = await createEnvironmentFile(ws, 'Staging')
    // A later pull deletes it again, leaving fresh state behind.
    await fs.rm(configOf(ws, 'staging'))
    await seedLeftover(ws, 'staging')
    expect(first.folder).toBe('staging')

    await createEnvironmentFile(ws, 'Staging')

    expect(await setAsideFolders(ws)).toHaveLength(2)
  })

  it('still treats a config-less folder holding anything besides .state/ as taken, moving nothing', async () => {
    const ws = newWorkspace()
    await seedLeftover(ws, 'staging')
    await fs.writeFile(join(ws, 'environments', 'staging', 'notes.txt'), 'mine')

    await expect(createEnvironmentFile(ws, 'Staging')).rejects.toThrow(/ENVIRONMENT_NAME_CONFLICT/)

    expect(await setAsideFolders(ws)).toEqual([])
    expect(await fs.readdir(join(ws, 'environments', 'staging', '.state'))).toHaveLength(2)
  })

  it('still treats a folder with an unreadable config.json as taken, moving nothing', async () => {
    const ws = newWorkspace()
    await seedLeftover(ws, 'staging')
    await fs.writeFile(configOf(ws, 'staging'), '{ <<<<<<< merge conflict')
    await seed(ws, 'dev', { id: 'D', name: 'Dev' })

    await expect(createEnvironmentFile(ws, 'Staging')).rejects.toThrow(/ENVIRONMENT_NAME_CONFLICT/)
    await expect(renameEnvironment(ws, 'D', 'Staging')).rejects.toThrow(/ENVIRONMENT_NAME_CONFLICT/)
    expect(await folderExists(ws, 'dev')).toBe(true)

    expect(await setAsideFolders(ws)).toEqual([])
    expect(await fs.readFile(configOf(ws, 'staging'), 'utf-8')).toBe('{ <<<<<<< merge conflict')
  })

  it('fails without creating anything when the state cannot be set aside, leaving it in place', async () => {
    const ws = newWorkspace()
    await seedLeftover(ws, 'staging')
    vi.spyOn(fs, 'rename').mockRejectedValue(
      Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    )

    await expect(createEnvironmentFile(ws, 'Staging')).rejects.toThrow(/EACCES/)

    expect(await fs.readdir(join(ws, 'environments', 'staging', '.state'))).toHaveLength(2)
    expect(
      await fs
        .access(configOf(ws, 'staging'))
        .then(() => true)
        .catch(() => false)
    ).toBe(false)
  })
})

// ── ISS-0199 — a pulled rename leaves this machine's .state/ in the old folder ──

describe('pulled rename: the leftover .state/ follows its environment (ISS-0199)', () => {
  const stateOf = (ws: string, folder: string): string => join(ws, 'environments', folder, '.state')

  const exists = (p: string): Promise<boolean> =>
    fs
      .access(p)
      .then(() => true)
      .catch(() => false)

  /**
   * Environment `id` living in `from/` with one cookie and one local override on this
   * machine, then what a pull of a teammate's rename does: the tracked `config.json`
   * moves to `to/` (same id, new name), the ignored `.state/` stays in `from/`.
   */
  async function seedPulledRename(ws: string, from: string, to: string, id = 'X'): Promise<void> {
    await seed(ws, from, { id, name: from })
    await captureFromResponse(ws, id, 'https://api.example.com/login', ['sid=abc; Path=/'])
    await writeLocalValues(ws, id, { version: 1, variables: { token: 'local-only' } })
    await fs.rm(configOf(ws, from))
    await seed(ws, to, { id, name: to })
  }

  async function cookieNames(ws: string, id = 'X'): Promise<string[]> {
    return (await getMatchingCookies(ws, id, 'https://api.example.com/orders')).map((c) => c.name)
  }

  it('moves the state into the renamed environment, which then reads its cookies and local values', async () => {
    const ws = newWorkspace()
    await seedPulledRename(ws, 'staging', 'stage')
    expect(await cookieNames(ws)).toEqual([])

    const { environments, unreadable } = await listEnvironmentsWithErrors(ws)

    expect(environments.map((e) => [e.id, e.folder])).toEqual([['X', 'stage']])
    expect(unreadable).toEqual([])
    expect(await cookieNames(ws)).toEqual(['sid'])
    expect((await readLocalValues(ws, 'X')).variables).toEqual({ token: 'local-only' })
    expect(await folderExists(ws, 'staging')).toBe(false)
  })

  it('does nothing more on a second listing', async () => {
    const ws = newWorkspace()
    await seedPulledRename(ws, 'staging', 'stage')
    await listEnvironments(ws)
    const before = await fs.readFile(join(stateOf(ws, 'stage'), 'cookies.json'), 'utf-8')

    expect((await listEnvironments(ws)).map((e) => e.folder)).toEqual(['stage'])

    expect(await fs.readdir(join(ws, 'environments'))).toEqual(['stage'])
    expect(await fs.readFile(join(stateOf(ws, 'stage'), 'cookies.json'), 'utf-8')).toBe(before)
  })

  it('leaves both folders alone when the renamed environment already has a .state/', async () => {
    const ws = newWorkspace()
    await seedPulledRename(ws, 'staging', 'stage')
    await fs.mkdir(stateOf(ws, 'stage'), { recursive: true })
    await fs.writeFile(join(stateOf(ws, 'stage'), 'localvalues.json'), 'theirs')

    await listEnvironments(ws)

    expect(await fs.readdir(stateOf(ws, 'stage'))).toEqual(['localvalues.json'])
    expect(await fs.readFile(join(stateOf(ws, 'stage'), 'localvalues.json'), 'utf-8')).toBe(
      'theirs'
    )
    expect((await fs.readdir(stateOf(ws, 'staging'))).sort()).toEqual([
      'cookies.json',
      'localvalues.json'
    ])
  })

  it('leaves a leftover whose jar names no listed environment (a pulled delete)', async () => {
    const ws = newWorkspace()
    await seedPulledRename(ws, 'staging', 'stage')
    await fs.rm(join(ws, 'environments', 'stage'), { recursive: true })
    await seed(ws, 'stage', { id: 'OTHER', name: 'stage' })

    await listEnvironments(ws)

    expect(await exists(stateOf(ws, 'stage'))).toBe(false)
    expect((await fs.readdir(stateOf(ws, 'staging'))).sort()).toEqual([
      'cookies.json',
      'localvalues.json'
    ])
  })

  it('leaves a leftover with no cookie jar, since nothing names its environment', async () => {
    const ws = newWorkspace()
    await seedPulledRename(ws, 'staging', 'stage')
    await fs.rm(join(stateOf(ws, 'staging'), 'cookies.json'))

    await listEnvironments(ws)

    expect(await exists(stateOf(ws, 'stage'))).toBe(false)
    expect(await fs.readdir(stateOf(ws, 'staging'))).toEqual(['localvalues.json'])
  })

  it('leaves the leftover when two listed folders share the jar’s id', async () => {
    const ws = newWorkspace()
    await seedPulledRename(ws, 'staging', 'stage')
    await seed(ws, 'stage-copy', { id: 'X', name: 'stage-copy' })

    const listed = await listEnvironments(ws)

    expect(listed.map((e) => e.folder).sort()).toEqual(['stage', 'stage-copy'])
    expect(await exists(stateOf(ws, 'stage'))).toBe(false)
    expect(await exists(stateOf(ws, 'stage-copy'))).toBe(false)
    expect(await exists(join(stateOf(ws, 'staging'), 'cookies.json'))).toBe(true)
  })

  it.each([
    ['a jar that does not parse', '{ not json'],
    ['a jar with no environmentId', '{"cookies":[]}'],
    ['a jar whose environmentId is not a string', '{"environmentId":7,"cookies":[]}']
  ])('leaves the leftover and still lists with %s', async (_label, jar) => {
    const ws = newWorkspace()
    await seedPulledRename(ws, 'staging', 'stage')
    await fs.writeFile(join(stateOf(ws, 'staging'), 'cookies.json'), jar)

    expect((await listEnvironments(ws)).map((e) => e.folder)).toEqual(['stage'])

    expect(await exists(stateOf(ws, 'stage'))).toBe(false)
    expect(await fs.readFile(join(stateOf(ws, 'staging'), 'cookies.json'), 'utf-8')).toBe(jar)
  })

  it('leaves a config-less folder that also holds the user’s files', async () => {
    const ws = newWorkspace()
    await seedPulledRename(ws, 'staging', 'stage')
    await fs.writeFile(join(ws, 'environments', 'staging', 'notes.txt'), 'mine')

    await listEnvironments(ws)

    expect(await exists(stateOf(ws, 'stage'))).toBe(false)
    expect(await exists(join(stateOf(ws, 'staging'), 'cookies.json'))).toBe(true)
  })

  it('never moves a .state that is a link, nor follows it', async () => {
    const ws = newWorkspace()
    await seed(ws, 'stage', { id: 'X', name: 'stage' })
    const outside = newWorkspace()
    await fs.writeFile(join(outside, 'cookies.json'), '{"environmentId":"X","cookies":[]}')
    await fs.mkdir(join(ws, 'environments', 'staging'))
    await fs.symlink(outside, stateOf(ws, 'staging'), 'junction')

    await listEnvironments(ws)

    expect(await exists(stateOf(ws, 'stage'))).toBe(false)
    expect((await fs.lstat(stateOf(ws, 'staging'))).isSymbolicLink()).toBe(true)
    expect(await fs.readdir(outside)).toEqual(['cookies.json'])
  })

  it('still lists, leaving both folders as they were, when the move fails', async () => {
    const ws = newWorkspace()
    await seedPulledRename(ws, 'staging', 'stage')
    vi.spyOn(fs, 'rename').mockRejectedValue(
      Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    )

    expect((await listEnvironments(ws)).map((e) => e.folder)).toEqual(['stage'])

    expect(await exists(stateOf(ws, 'stage'))).toBe(false)
    expect((await fs.readdir(stateOf(ws, 'staging'))).sort()).toEqual([
      'cookies.json',
      'localvalues.json'
    ])
  })

  it('moves the state once when two listings run together', async () => {
    const ws = newWorkspace()
    await seedPulledRename(ws, 'staging', 'stage')

    const [a, b] = await Promise.all([listEnvironments(ws), listEnvironments(ws)])

    expect(a.map((e) => e.folder)).toEqual(['stage'])
    expect(b.map((e) => e.folder)).toEqual(['stage'])
    expect(await folderExists(ws, 'staging')).toBe(false)
    expect(await cookieNames(ws)).toEqual(['sid'])
    expect((await readLocalValues(ws, 'X')).variables).toEqual({ token: 'local-only' })
  })
})
