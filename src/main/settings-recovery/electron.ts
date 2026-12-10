/**
 * Electron wiring of the settings-recovery prompts (`recovery.ts` holds the
 * logic). Loaded on demand from `index.ts`, only when the settings file is
 * found unusable, so it stays off the cold-start path.
 */
import { app, BrowserWindow, dialog, shell } from 'electron'
import {
  hasValidBackup,
  loadSettingsFile,
  readAppSettings,
  resetAppSettingsToDefaults,
  restoreAppSettingsFromBackup,
  restoreAppSettingsFromMemory,
  SETTINGS_FILE
} from '../ipc/appsettings.ipc'
import {
  ensureSettingsUsableAtStartup,
  promptBrokenSettingsAtRuntime,
  type MessageBoxRequest,
  type RecoveryDeps
} from './recovery'
import { recoveryStrings } from './strings'

function deps(locale: string, parent: BrowserWindow | null): RecoveryDeps {
  return {
    load: () => loadSettingsFile(),
    hasValidBackup,
    restoreFromBackup: restoreAppSettingsFromBackup,
    resetToDefaults: resetAppSettingsToDefaults,
    restoreFromMemory: restoreAppSettingsFromMemory,
    showMessageBox: async (request: MessageBoxRequest) => {
      const options = { ...request, noLink: true }
      const result =
        parent && !parent.isDestroyed()
          ? await dialog.showMessageBox(parent, options)
          : await dialog.showMessageBox(options)
      return result.response
    },
    // A fixed path of the app's own, never renderer input.
    showInFolder: (path) => shell.showItemInFolder(path),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    settingsPath: SETTINGS_FILE,
    strings: recoveryStrings(locale)
  }
}

/** Before the main window: the settings language is unknown, so the system's is used. */
export function runStartupSettingsGate(): Promise<'ok' | 'quit'> {
  return ensureSettingsUsableAtStartup(deps(app.getLocale(), null))
}

let runtimePromptOpen = false

/** Shown at most once at a time, over the main window, in the language last read. */
export function promptRuntimeBrokenSettings(): void {
  if (runtimePromptOpen) return
  runtimePromptOpen = true
  const parent = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed()) ?? null
  const locale = readAppSettings().language
  void promptBrokenSettingsAtRuntime(deps(locale, parent))
    .catch(() => console.error('[appsettings] The settings recovery prompt failed.'))
    .finally(() => {
      runtimePromptOpen = false
    })
}
