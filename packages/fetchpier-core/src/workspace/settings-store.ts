import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type { HttpSettingInvalidWarning, HttpVersion, WorkspaceHttpSettings } from '@shared/types'
import { DEFAULT_WORKSPACE_HTTP_SETTINGS } from './defaults'
import { atomicWriteFile } from './atomic-write'
import { CoreError } from '../shared/context'
import { describeError } from '../shared/describe-error'

const SETTINGS_FILE = '.fetchpier/settings.json'

interface SettingsFile {
  version?: number
  /** Hand-editable: validated field by field on load ({@link sanitizeHttpSettings}). */
  http?: unknown
  [key: string]: unknown
}

async function readSettingsFile(workspacePath: string): Promise<SettingsFile> {
  const filePath = join(workspacePath, SETTINGS_FILE)
  try {
    const raw = await fs.readFile(filePath, 'utf-8')
    const parsed = JSON.parse(raw) as SettingsFile
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

async function writeSettingsFile(workspacePath: string, content: SettingsFile): Promise<void> {
  const filePath = join(workspacePath, SETTINGS_FILE)
  await atomicWriteFile(filePath, JSON.stringify(content, null, 2))
}

/** The workspace HTTP settings as loaded, with what could not be used. */
export interface CheckedHttpSettings {
  settings: WorkspaceHttpSettings
  /** One per invalid field of the `http` block, in field order. Names only, never values. */
  warnings: HttpSettingInvalidWarning[]
}

const HTTP_VERSIONS: readonly HttpVersion[] = ['auto', 'http1', 'http2']

const BOOLEAN_FIELDS = [
  'verifySsl',
  'followRedirects',
  'followAuthorizationOnRedirect',
  'encodeUrl',
  'disableCookieJar'
] as const

/** The fields validated here; every other key of the block passes through. */
const CHECKED_FIELDS: ReadonlySet<string> = new Set([
  'httpVersion',
  'maxRedirects',
  ...BOOLEAN_FIELDS
])

/**
 * Merge a `.fetchpier/settings.json` `http` block over the defaults, field by
 * field, with the per-request `# @settings` parser's rules: `httpVersion` one of
 * its values, the switches booleans, `maxRedirects` an integer ≥ 0. No coercion
 * (`"5"` is invalid). An invalid field keeps its default and is reported; an
 * absent one is silently the default. A block that is not an object gives every
 * default and one advisory naming `http`. The `tls`, `binaryFileLimits` and
 * `findings` sub-blocks (and any key of a newer version) pass through as they
 * are: each sub-block has its own validation.
 */
export function sanitizeHttpSettings(raw: unknown): CheckedHttpSettings {
  const settings: WorkspaceHttpSettings = { ...DEFAULT_WORKSPACE_HTTP_SETTINGS }
  const warnings: HttpSettingInvalidWarning[] = []
  if (raw === undefined) return { settings, warnings }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { settings, warnings: [{ code: 'HTTP_SETTING_INVALID', field: 'http' }] }
  }
  const block = raw as Record<string, unknown>
  const invalid = (field: HttpSettingInvalidWarning['field']): void => {
    warnings.push({ code: 'HTTP_SETTING_INVALID', field })
  }

  for (const [key, value] of Object.entries(block)) {
    if (!CHECKED_FIELDS.has(key)) (settings as unknown as Record<string, unknown>)[key] = value
  }

  const version = block.httpVersion
  if (version !== undefined) {
    if (typeof version === 'string' && (HTTP_VERSIONS as readonly string[]).includes(version)) {
      settings.httpVersion = version as HttpVersion
    } else invalid('httpVersion')
  }
  for (const field of BOOLEAN_FIELDS) {
    const value = block[field]
    if (value === undefined) continue
    if (typeof value === 'boolean') settings[field] = value
    else invalid(field)
  }
  const max = block.maxRedirects
  if (max !== undefined) {
    if (typeof max === 'number' && Number.isInteger(max) && max >= 0) settings.maxRedirects = max
    else invalid('maxRedirects')
  }
  return { settings, warnings }
}

/**
 * Read `<workspace>/.fetchpier/settings.json` and merge its `http` block with
 * the defaults. Pure I/O — the per-session cache and the renderer broadcast
 * live in the desktop adapter.
 */
export async function loadHttpSettings(workspacePath: string): Promise<WorkspaceHttpSettings> {
  return (await loadHttpSettingsChecked(workspacePath)).settings
}

/**
 * Load the settings with the advisories for the `http` fields that could not be
 * used (see {@link sanitizeHttpSettings}). `strict` reads as
 * {@link loadHttpSettingsStrict} does (the command line); otherwise as
 * {@link loadHttpSettings}.
 *
 * @throws CoreError `WORKSPACE_INVALID`, strict only, when the file cannot be read or parsed.
 */
export async function loadHttpSettingsChecked(
  workspacePath: string,
  options: { strict?: boolean } = {}
): Promise<CheckedHttpSettings> {
  const file = options.strict
    ? await readSettingsFileStrict(workspacePath)
    : await readSettingsFile(workspacePath)
  return sanitizeHttpSettings(file.http)
}

/**
 * Like {@link loadHttpSettings}, but an existing file that cannot be parsed is
 * an error instead of a silent fall-back to defaults. Falling back silently drops
 * the TLS block and the HTTP settings, and the run then fails far from its cause.
 * A missing file still means defaults. Used by the command line.
 *
 * @throws CoreError `WORKSPACE_INVALID` naming the file and the parse error.
 */
export async function loadHttpSettingsStrict(
  workspacePath: string
): Promise<WorkspaceHttpSettings> {
  return (await loadHttpSettingsChecked(workspacePath, { strict: true })).settings
}

/**
 * Read the whole settings file strictly: a missing file is `{}`; any other read
 * error, a parse error or a non-object root throws.
 *
 * @throws CoreError `WORKSPACE_INVALID` naming the file and the cause.
 */
async function readSettingsFileStrict(workspacePath: string): Promise<SettingsFile> {
  const filePath = join(workspacePath, SETTINGS_FILE)
  let raw: string
  try {
    raw = await fs.readFile(filePath, 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new CoreError(
      'WORKSPACE_INVALID',
      `Workspace settings could not be read: ${filePath}: ${describeError(err)}`
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new CoreError(
      'WORKSPACE_INVALID',
      `Workspace settings could not be read: ${filePath}: ${describeError(err)}`
    )
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CoreError(
      'WORKSPACE_INVALID',
      `Workspace settings could not be read: ${filePath}: expected a JSON object`
    )
  }
  return parsed as SettingsFile
}

/**
 * Persist a partial HTTP-settings patch and return the merged result. Pure I/O —
 * caching and broadcasting are the adapter's responsibility.
 *
 * The existing file is read strictly: rewriting from a lenient `{}` would turn a
 * temporary parse failure (a merge conflict, a hand-edit typo) into permanent
 * loss of the TLS block, the findings policy and every unknown key.
 *
 * @throws CoreError `WORKSPACE_INVALID` when the existing file cannot be read or
 *   parsed; nothing is written.
 */
export async function updateHttpSettings(
  workspacePath: string,
  partial: Partial<WorkspaceHttpSettings>
): Promise<WorkspaceHttpSettings> {
  const file = await readSettingsFileStrict(workspacePath)
  // Over the sanitized settings: a hand-edited invalid value, never in effect,
  // is replaced on save by the default the app was running with.
  const current = sanitizeHttpSettings(file.http).settings
  const next: WorkspaceHttpSettings = { ...current, ...partial }
  const updated: SettingsFile = { ...file, http: next }
  if (!updated.version) updated.version = 1
  await writeSettingsFile(workspacePath, updated)
  return next
}
