import { ipcMain, app } from 'electron'
import { join } from 'path'
import { readFileSync } from 'fs'
// The narrow subpath, not the barrel. This module is read before the main
// window is created, and the barrel would drag the request domain — and with it
// the network client — onto that path, postponing the window by ~200 ms
// (REQ deferred cold-path dependencies). The subpath carries nothing but the
// durable-write helpers.
import { atomicWriteFileSync } from '@fetchpier/core/atomic-write'
import type {
  ActivityPanelSettings,
  AppearancePalettes,
  AppSettings,
  AppSettingsSaveStatus,
  Theme,
  TlsScopeSettings,
  UpdatesSettings
} from '../../shared/types'
import { DEFAULT_UPDATES_SETTINGS, THEMES } from '../../shared/types'

export const SETTINGS_FILE = join(app.getPath('userData'), 'appsettings.json')
/**
 * The one copy of the previous valid configuration. Every successful write
 * first copies the settings file, exactly as it was just read and parsed, here;
 * a file that did not parse is never copied (ISS-0206 owner decision).
 */
export const BACKUP_FILE = join(app.getPath('userData'), 'appsettings.previous.json')

const INTERVAL_DAYS_MIN = 1
const INTERVAL_DAYS_MAX = 365

const DEFAULTS: AppSettings = {
  zoomFactor: 1.0,
  language: 'en',
  requestTimeoutSeconds: 30,
  proxy: {
    enabled: false,
    url: '',
    username: '',
    password: ''
  },
  lastVersion: null,
  updates: { ...DEFAULT_UPDATES_SETTINGS },
  theme: 'system',
  hideSecretsInResponses: true
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Anything that isn't a version string reads as "never shown" (see AppSettings). */
function sanitizeLastVersion(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

/**
 * The theme is read before the main window exists and decides the colour it is
 * constructed with, so an out-of-range value must degrade rather than throw:
 * anything outside the permitted set reads as `'system'`.
 */
function sanitizeTheme(value: unknown): Theme {
  return THEMES.includes(value as Theme) ? (value as Theme) : 'system'
}

/**
 * Field by field: a value of the wrong type falls back to its default and the
 * rest of the section survives. Never throws, whatever JSON object it is given.
 */
function sanitizeStoredUpdates(value: unknown): UpdatesSettings {
  const raw = isPlainObject(value) ? value : {}
  const intervalDays =
    typeof raw.intervalDays === 'number'
      ? clampIntervalDays(raw.intervalDays)
      : DEFAULTS.updates.intervalDays
  const updates: UpdatesSettings = {
    ...raw,
    autoCheckEnabled:
      typeof raw.autoCheckEnabled === 'boolean'
        ? raw.autoCheckEnabled
        : DEFAULTS.updates.autoCheckEnabled,
    intervalDays,
    lastCheckAt: typeof raw.lastCheckAt === 'string' ? raw.lastCheckAt : null
  }
  // If `lastCheckAt` ends up null (default constant, manually edited file,
  // partial migration from an older version), stamp it now so the runtime
  // never sees null. `shouldAutoOpenUpdates` treats null as "never prompted →
  // prompt now", which would fire the dialog on the very first IPC call.
  if (updates.lastCheckAt === null) {
    updates.lastCheckAt = initialLastCheckAt(updates.intervalDays)
  }
  return updates
}

function sanitizeStoredProxy(value: unknown): AppSettings['proxy'] {
  const raw = isPlainObject(value) ? value : {}
  const str = (v: unknown, d: string): string => (typeof v === 'string' ? v : d)
  return {
    ...raw,
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULTS.proxy.enabled,
    url: str(raw.url, DEFAULTS.proxy.url),
    username: str(raw.username, DEFAULTS.proxy.username),
    password: str(raw.password, DEFAULTS.proxy.password)
  }
}

function mergeDefaults(parsed: Record<string, unknown>): AppSettings {
  const rest = { ...parsed }
  delete rest.tls
  delete rest.activityPanel
  return {
    ...DEFAULTS,
    ...(rest as Partial<AppSettings>),
    language: typeof parsed.language === 'string' ? parsed.language : DEFAULTS.language,
    requestTimeoutSeconds:
      typeof parsed.requestTimeoutSeconds === 'number' &&
      Number.isFinite(parsed.requestTimeoutSeconds)
        ? parsed.requestTimeoutSeconds
        : DEFAULTS.requestTimeoutSeconds,
    lastVersion: sanitizeLastVersion(parsed.lastVersion),
    theme: sanitizeTheme(parsed.theme),
    // Safe default: only an explicit `false` shows secrets in the response viewer.
    hideSecretsInResponses: parsed.hideSecretsInResponses !== false,
    proxy: sanitizeStoredProxy(parsed.proxy),
    updates: sanitizeStoredUpdates(parsed.updates),
    ...(isPlainObject(parsed.tls) ? { tls: parsed.tls as unknown as TlsScopeSettings } : {}),
    ...(isPlainObject(parsed.activityPanel)
      ? { activityPanel: parsed.activityPanel as unknown as ActivityPanelSettings }
      : {})
  }
}

/**
 * Produce the initial `lastCheckAt` stamp for a brand-new install so the
 * auto-update prompt fires one day after first launch, regardless of the
 * user's configured interval. Formula: `now - (intervalDays - 1) days`,
 * which makes `shouldAutoOpenUpdates` return true exactly 24 h later.
 */
function initialLastCheckAt(intervalDays: number): string {
  const dayMs = 24 * 60 * 60 * 1000
  const offsetDays = Math.max(0, intervalDays - 1)
  return new Date(Date.now() - offsetDays * dayMs).toISOString()
}

// ── The settings file as found on disk ───────────────────────────────────────

/**
 * What one read of a settings file found. Only `missing` may be initialized;
 * `unreadable` (locked, no permission, I/O error) and `broken` (does not parse,
 * or its root is not an object) are never written over by a settings change.
 */
export type SettingsFileState =
  | { kind: 'ok'; parsed: Record<string, unknown>; text: string }
  | { kind: 'missing' }
  | { kind: 'unreadable'; code: string }
  | { kind: 'broken' }

export type SettingsProblem = 'unreadable' | 'broken'

function errorCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'UNKNOWN'
}

/** Read and sort one settings file. Never throws, never logs file content. */
export function loadSettingsFile(path: string = SETTINGS_FILE): SettingsFileState {
  let text: string
  try {
    text = readFileSync(path, 'utf-8')
  } catch (err) {
    const code = errorCode(err)
    return code === 'ENOENT' ? { kind: 'missing' } : { kind: 'unreadable', code }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    // The parse error's message quotes the file around the fault, which may be
    // a credential: it is dropped, never logged nor rethrown.
    return { kind: 'broken' }
  }
  return isPlainObject(parsed) ? { kind: 'ok', parsed, text } : { kind: 'broken' }
}

// ── Session state ────────────────────────────────────────────────────────────

/** The last configuration read successfully; what the app works from while the file is unusable. */
let lastGood: AppSettings | null = null
/** Changes the lenient writer could not persist, written with the next successful write. */
let pending: AppSettingsPatch | null = null
/** Why the last attempt to persist failed, or null when everything is on disk. */
let saveProblem: AppSettingsSaveStatus['problem'] = null
let warnedUnavailable = false
let problemListener: ((problem: SettingsProblem) => void) | null = null

/**
 * Called (synchronously, at most once per episode) when a read or write finds
 * the settings file unusable while the app is running. The episode ends when
 * the file reads again. Registered by the main process after startup.
 */
export function setAppSettingsProblemListener(
  listener: ((problem: SettingsProblem) => void) | null
): void {
  problemListener = listener
}

let reportedProblem: SettingsProblem | null = null

function noteProblem(state: { kind: SettingsProblem; code?: string }): void {
  if (!warnedUnavailable) {
    warnedUnavailable = true
    console.warn(
      state.kind === 'broken'
        ? '[appsettings] The settings file does not parse; it is left untouched.'
        : `[appsettings] The settings file cannot be read (${state.code}); it is left untouched.`
    )
  }
  if (reportedProblem !== state.kind) {
    reportedProblem = state.kind
    problemListener?.(state.kind)
  }
}

function noteFileUsable(): void {
  warnedUnavailable = false
  reportedProblem = null
}

function inMemory(): AppSettings {
  const base = lastGood ?? mergeDefaults({})
  return pending ? applyPatch(base, pending) : base
}

/**
 * Persist `next`. When the file was read and parsed (`ok`), its exact text is
 * copied to the backup first; both writes are atomic. Throws on failure, in
 * which case the settings file is unchanged.
 */
function commit(state: SettingsFileState, next: AppSettings): void {
  if (state.kind === 'ok') atomicWriteFileSync(BACKUP_FILE, state.text)
  atomicWriteFileSync(SETTINGS_FILE, JSON.stringify(next, null, 2))
}

function settled(next: AppSettings): AppSettings {
  lastGood = next
  pending = null
  saveProblem = null
  return next
}

/**
 * The settings to use now. A usable file is read (and a change kept in memory
 * is written to it); a missing file is created; a file that cannot be read or
 * does not parse leaves the app on the last configuration read successfully,
 * never on the defaults while one exists, and is never written.
 */
export function readAppSettings(): AppSettings {
  const state = loadSettingsFile()
  if (state.kind === 'unreadable' || state.kind === 'broken') {
    noteProblem(state)
    if (pending) saveProblem = state.kind
    return inMemory()
  }
  noteFileUsable()
  // A missing file (first run, or deleted on purpose) is initialized with the defaults.
  const base = mergeDefaults(state.kind === 'ok' ? state.parsed : {})
  if (state.kind === 'ok' && !pending) {
    lastGood = base
    return base
  }
  const next = pending ? applyPatch(base, pending) : base
  try {
    commit(state, next)
    return settled(next)
  } catch (err) {
    console.error('[appsettings] Failed to write the settings file:', errorCode(err))
    if (pending) saveProblem = 'write-failed'
    if (state.kind === 'ok') lastGood = base
    return next
  }
}

/** Patch accepting partial values for nested sections. */
export interface AppSettingsPatch {
  zoomFactor?: number
  language?: string
  requestTimeoutSeconds?: number
  proxy?: Partial<AppSettings['proxy']>
  windowState?: AppSettings['windowState']
  /** Stamped when the About dialog is shown for a version it doesn't already hold. */
  lastVersion?: string | null
  /** The user's theme preference — see `AppSettings.theme`. */
  theme?: Theme
  /** See `AppSettings.hideSecretsInResponses`. */
  hideSecretsInResponses?: boolean
  updates?: Partial<UpdatesSettings>
  /** Replace the TLS scope settings wholesale (callers compose the new value). */
  tls?: TlsScopeSettings
  /** Replace the activity-panel UI prefs wholesale. */
  activityPanel?: ActivityPanelSettings
  /**
   * Replace the palette preferences wholesale. Typed like `AppSettings`'s raw
   * field; the appearance handler is the one writer and passes a normalized
   * `AppearancePalettes`.
   */
  appearancePalettes?: AppearancePalettes | unknown
}

/** A strict write found the settings file unusable and wrote nothing. Carries no file content. */
export class AppSettingsUnavailableError extends Error {
  constructor(readonly problem: SettingsProblem) {
    super(
      problem === 'broken'
        ? 'The settings file does not parse; nothing was saved.'
        : 'The settings file cannot be read; nothing was saved.'
    )
    this.name = 'AppSettingsUnavailableError'
  }
}

function prepareWrite(
  partial: AppSettingsPatch
):
  | { state: SettingsFileState; next: AppSettings }
  | { state: { kind: SettingsProblem; code?: string } } {
  const state = loadSettingsFile()
  if (state.kind === 'unreadable' || state.kind === 'broken') return { state }
  noteFileUsable()
  // A missing file (first run, or deleted on purpose) is initialized with the defaults.
  const base = mergeDefaults(state.kind === 'ok' ? state.parsed : {})
  const withPending = pending ? applyPatch(base, pending) : base
  return { state, next: applyPatch(withPending, partial) }
}

/**
 * Like `writeAppSettings`, but a failed write throws instead of being logged,
 * and a file that cannot be read or does not parse is refused with
 * `AppSettingsUnavailableError`: nothing is written and nothing is kept. For
 * changes whose failure the user must see (appearance and certificate changes
 * surface it inline) rather than silently lose.
 */
export function writeAppSettingsStrict(partial: AppSettingsPatch): AppSettings {
  const prepared = prepareWrite(partial)
  if (!('next' in prepared)) {
    noteProblem(prepared.state)
    throw new AppSettingsUnavailableError(prepared.state.kind)
  }
  commit(prepared.state, prepared.next)
  return settled(prepared.next)
}

/**
 * Never throws. When the file cannot be read, does not parse, or the write
 * fails, the change is kept in memory for the session (and applies at once),
 * logged once with a fixed text, and written with the next successful write or
 * read. `getAppSettingsSaveStatus` tells the renderer.
 */
export function writeAppSettings(partial: AppSettingsPatch): AppSettings {
  const prepared = prepareWrite(partial)
  if (!('next' in prepared)) {
    noteProblem(prepared.state)
    pending = mergePatches(pending, partial)
    saveProblem = prepared.state.kind
    return inMemory()
  }
  try {
    commit(prepared.state, prepared.next)
    return settled(prepared.next)
  } catch (err) {
    console.error('[appsettings] Failed to write the settings file:', errorCode(err))
    pending = mergePatches(pending, partial)
    saveProblem = 'write-failed'
    return inMemory()
  }
}

function applyPatch(current: AppSettings, partial: AppSettingsPatch): AppSettings {
  const nextActivityPanel: ActivityPanelSettings | undefined =
    partial.activityPanel !== undefined ? partial.activityPanel : current.activityPanel
  const updated: AppSettings = {
    ...current,
    ...partial,
    proxy: { ...current.proxy, ...(partial.proxy ?? {}) },
    updates: { ...current.updates, ...(partial.updates ?? {}) },
    ...(partial.tls !== undefined ? { tls: partial.tls } : current.tls ? { tls: current.tls } : {}),
    ...(nextActivityPanel !== undefined ? { activityPanel: nextActivityPanel } : {})
  }
  return updated
}

/** Accumulate refused patches: later wins, nested sections merge like `applyPatch`. */
function mergePatches(a: AppSettingsPatch | null, b: AppSettingsPatch): AppSettingsPatch {
  if (!a) return { ...b }
  return {
    ...a,
    ...b,
    ...(a.proxy || b.proxy ? { proxy: { ...(a.proxy ?? {}), ...(b.proxy ?? {}) } } : {}),
    ...(a.updates || b.updates ? { updates: { ...(a.updates ?? {}), ...(b.updates ?? {}) } } : {})
  }
}

/** Whether every change is on disk, and if not, why. */
export function getAppSettingsSaveStatus(): AppSettingsSaveStatus {
  return { unsaved: pending !== null, problem: pending !== null ? saveProblem : null }
}

/** Try again to write the changes kept in memory (a read writes them when it can). */
export function retryAppSettingsSave(): AppSettingsSaveStatus {
  readAppSettings()
  return getAppSettingsSaveStatus()
}

// ── Recovery (startup and runtime prompts) ───────────────────────────────────

/** Whether the backup exists and parses to an object. */
export function hasValidBackup(): boolean {
  return loadSettingsFile(BACKUP_FILE).kind === 'ok'
}

/**
 * Replace a broken settings file with the backup, byte for byte. The broken
 * file is not copied anywhere. Throws when the backup is not valid or the
 * write fails.
 */
export function restoreAppSettingsFromBackup(): void {
  const backup = loadSettingsFile(BACKUP_FILE)
  if (backup.kind !== 'ok') throw new Error('No valid backup of the settings file.')
  atomicWriteFileSync(SETTINGS_FILE, backup.text)
  noteFileUsable()
}

/** Replace a broken settings file with the defaults (after the user confirmed). */
export function resetAppSettingsToDefaults(): void {
  atomicWriteFileSync(SETTINGS_FILE, JSON.stringify(mergeDefaults({}), null, 2))
  noteFileUsable()
}

/**
 * Replace a settings file found broken while the app runs with the
 * configuration held in memory (newer than the backup). Throws on failure, or
 * when nothing was ever read in this session.
 */
export function restoreAppSettingsFromMemory(): void {
  if (!lastGood) throw new Error('No configuration was read in this session.')
  const next = inMemory()
  atomicWriteFileSync(SETTINGS_FILE, JSON.stringify(next, null, 2))
  noteFileUsable()
  settled(next)
}

function clampIntervalDays(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_UPDATES_SETTINGS.intervalDays
  return Math.min(INTERVAL_DAYS_MAX, Math.max(INTERVAL_DAYS_MIN, Math.round(value)))
}

function sanitizeUpdates(partial: Partial<UpdatesSettings>): Partial<UpdatesSettings> {
  const out: Partial<UpdatesSettings> = {}
  if (partial.intervalDays !== undefined) {
    out.intervalDays = clampIntervalDays(partial.intervalDays)
  }
  if (partial.autoCheckEnabled !== undefined) {
    out.autoCheckEnabled = !!partial.autoCheckEnabled
  }
  if (partial.lastCheckAt !== undefined) {
    out.lastCheckAt =
      partial.lastCheckAt === null || typeof partial.lastCheckAt === 'string'
        ? partial.lastCheckAt
        : null
  }
  return out
}

export function registerAppSettingsHandlers(): void {
  ipcMain.handle('appSettings:get', (): AppSettings => readAppSettings())
  ipcMain.handle('appSettings:set', (_event, partial: AppSettingsPatch): AppSettings =>
    writeAppSettings(partial)
  )
  ipcMain.handle('appSettings:getUpdates', (): UpdatesSettings => readAppSettings().updates)
  ipcMain.handle(
    'appSettings:setUpdates',
    (_event, partial: Partial<UpdatesSettings>): UpdatesSettings => {
      const sanitized = sanitizeUpdates(partial ?? {})
      const updated = writeAppSettings({ updates: sanitized })
      return updated.updates
    }
  )
  ipcMain.handle('appSettings:getSaveStatus', (): AppSettingsSaveStatus =>
    getAppSettingsSaveStatus()
  )
  ipcMain.handle('appSettings:retrySave', (): AppSettingsSaveStatus => retryAppSettingsSave())
}
