import { statSync } from 'node:fs'
import { join } from 'node:path'
import { BrowserWindow } from 'electron'
import { workspace } from '@fetchpier/core'
import type { HttpSettingInvalidWarning, WorkspaceHttpSettings } from '../../shared/types'

// File I/O lives in `@fetchpier/core/workspace`, reached through the workspace
// handle (`openWorkspace(path).settings`). This adapter adds the two pieces that
// are contextual to the desktop session: a per-process cache (so `http:send` can
// read settings synchronously) and the renderer broadcast.

//
// `.fetchpier/settings.json` travels with the team (git pull) and the watcher
// ignores dot-folders, so the cache carries the file's stamp (mtime + size) and
// a read whose stamp no longer matches is a miss: the next load reads the disk.

let cached: {
  workspacePath: string
  stamp: string | null
  settings: WorkspaceHttpSettings
} | null = null

/** The settings file's mtime + size, or null when it does not exist. */
function settingsFileStamp(workspacePath: string): string | null {
  try {
    const st = statSync(join(workspacePath, '.fetchpier', 'settings.json'))
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return null
  }
}

export async function loadHttpSettings(workspacePath: string): Promise<WorkspaceHttpSettings> {
  const hit = getCachedHttpSettings(workspacePath)
  if (hit) return hit
  // Stamp before reading: a write that lands during the read makes the next
  // check miss instead of pinning stale content under the new stamp.
  const stamp = settingsFileStamp(workspacePath)
  const { settings, warnings } = await workspace.openWorkspace(workspacePath).settings.loadChecked()
  if (warnings.length > 0) settingsWarnings.set(settings, warnings)
  cached = { workspacePath, stamp, settings }
  return settings
}

/**
 * The `HTTP_SETTING_INVALID` advisories of a loaded settings object: the `http`
 * fields of `.fetchpier/settings.json` that were replaced by their defaults.
 * Keyed by the object itself, so a caller always gets the advisories of the
 * settings it is using, never another load's. Empty for anything else.
 */
const settingsWarnings = new WeakMap<WorkspaceHttpSettings, HttpSettingInvalidWarning[]>()

export function httpSettingsWarningsFor(
  settings: WorkspaceHttpSettings
): HttpSettingInvalidWarning[] {
  return settingsWarnings.get(settings) ?? []
}

/**
 * Validate a partial settings patch. Throws when the patch is structurally
 * malformed (typed-wise the renderer enforces shape, but `.fetchpier/settings.json`
 * is also editable by hand). Currently checks `binaryFileLimits` invariants.
 */
function validatePartial(partial: Partial<WorkspaceHttpSettings>): void {
  if (partial.binaryFileLimits !== undefined) {
    const { warnBytes, blockBytes } = partial.binaryFileLimits
    if (!Number.isFinite(warnBytes) || !Number.isFinite(blockBytes)) {
      throw new Error('binaryFileLimits: warnBytes and blockBytes must be finite numbers')
    }
    if (warnBytes < 0 || blockBytes < 0) {
      throw new Error('binaryFileLimits: warnBytes and blockBytes must be ≥ 0')
    }
    if (warnBytes > blockBytes) {
      throw new Error('binaryFileLimits: warnBytes must be ≤ blockBytes')
    }
  }
  if (partial.findings !== undefined) validateFindingsPatch(partial.findings)
  // The plain http fields, with the rules the loader applies (ISS-0020).
  const [invalid] = workspace.sanitizeHttpSettings({
    httpVersion: partial.httpVersion,
    verifySsl: partial.verifySsl,
    followRedirects: partial.followRedirects,
    maxRedirects: partial.maxRedirects,
    followAuthorizationOnRedirect: partial.followAuthorizationOnRedirect,
    encodeUrl: partial.encodeUrl,
    disableCookieJar: partial.disableCookieJar
  }).warnings
  if (invalid) throw new Error(`${invalid.field}: invalid value`)
}

/**
 * The findings block the Workspace Settings section sends. Rule ids are not
 * checked against the catalog on purpose: an id this version does not know may
 * belong to a newer one, and the section keeps it verbatim on save.
 */
function validateFindingsPatch(findings: unknown): void {
  if (typeof findings !== 'object' || findings === null || Array.isArray(findings)) {
    throw new Error('findings: expected an object')
  }
  const f = findings as Record<string, unknown>
  if (f.enabled !== undefined && typeof f.enabled !== 'boolean') {
    throw new Error('findings: enabled must be a boolean')
  }
  if (
    f.disabledRules !== undefined &&
    (!Array.isArray(f.disabledRules) || f.disabledRules.some((id) => typeof id !== 'string'))
  ) {
    throw new Error('findings: disabledRules must be a list of rule ids')
  }
  if (
    f.certExpiryWarnDays !== undefined &&
    !(
      typeof f.certExpiryWarnDays === 'number' &&
      Number.isInteger(f.certExpiryWarnDays) &&
      f.certExpiryWarnDays >= 0
    )
  ) {
    throw new Error('findings: certExpiryWarnDays must be an integer ≥ 0')
  }
}

export async function updateHttpSettings(
  workspacePath: string,
  partial: Partial<WorkspaceHttpSettings>
): Promise<WorkspaceHttpSettings> {
  validatePartial(partial)
  const next = await workspace.openWorkspace(workspacePath).settings.update(partial)
  cached = { workspacePath, stamp: settingsFileStamp(workspacePath), settings: next }
  broadcast(next)
  return next
}

/**
 * The cached settings of `workspacePath`, or null on a miss — nothing cached for
 * that path, or the file changed on disk since it was read — so the caller loads.
 */
export function getCachedHttpSettings(workspacePath: string | null): WorkspaceHttpSettings | null {
  if (!workspacePath || !cached || cached.workspacePath !== workspacePath) return null
  if (cached.stamp !== settingsFileStamp(workspacePath)) return null
  return cached.settings
}

export function clearHttpSettingsCache(): void {
  cached = null
}

function broadcast(settings: WorkspaceHttpSettings): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('workspace:httpSettingsChanged', settings)
    }
  }
}
