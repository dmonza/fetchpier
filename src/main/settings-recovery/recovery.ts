/**
 * What the app does when its settings file exists but cannot be used
 * (ISS-0206 owner decision). Electron-free: the dialogs, the file manager and
 * the settings module come in through `RecoveryDeps`, so every branch is
 * unit-tested; `index.ts` wires the real ones.
 *
 * - Startup: a file that cannot be read is retried by itself for a short time,
 *   then the user may try again or quit; nothing is written. A broken file
 *   offers restore (when the backup is valid) or reset to defaults after a
 *   confirmation (only when it is not), plus try again, show in folder, quit.
 * - Runtime: a file found broken while the app runs is not written over; the
 *   user may write back the configuration held in memory, try again, show it
 *   in the folder, or close the prompt and keep working.
 */
import type { SettingsFileState } from '../ipc/appsettings.ipc'
import { fill, type RecoveryStrings } from './strings'

export interface MessageBoxRequest {
  type: 'warning' | 'error' | 'question'
  title: string
  message: string
  detail?: string
  buttons: string[]
  defaultId: number
  cancelId: number
}

export interface RecoveryDeps {
  load: () => SettingsFileState
  hasValidBackup: () => boolean
  restoreFromBackup: () => void
  resetToDefaults: () => void
  restoreFromMemory: () => void
  /** Resolves with the index of the button chosen. */
  showMessageBox: (request: MessageBoxRequest) => Promise<number>
  showInFolder: (path: string) => void
  sleep: (ms: number) => Promise<void>
  settingsPath: string
  strings: RecoveryStrings
}

/** How long an unreadable file is retried silently at startup before asking. */
export const AUTO_RETRY_ATTEMPTS = 5
export const AUTO_RETRY_DELAY_MS = 300

type Usable = { kind: 'ok' } | { kind: 'missing' }
function isUsable(state: SettingsFileState): state is SettingsFileState & Usable {
  return state.kind === 'ok' || state.kind === 'missing'
}

async function retryUnreadable(
  deps: RecoveryDeps,
  first: SettingsFileState
): Promise<SettingsFileState> {
  let state = first
  for (let i = 0; i < AUTO_RETRY_ATTEMPTS && state.kind === 'unreadable'; i++) {
    await deps.sleep(AUTO_RETRY_DELAY_MS)
    state = deps.load()
  }
  return state
}

async function confirmReset(deps: RecoveryDeps): Promise<boolean> {
  const s = deps.strings
  const choice = await deps.showMessageBox({
    type: 'warning',
    title: s.title,
    message: s.resetConfirmMessage,
    detail: s.resetConfirmDetail,
    buttons: [s.resetConfirm, s.cancel],
    defaultId: 1,
    cancelId: 1
  })
  return choice === 0
}

async function reportWriteFailure(deps: RecoveryDeps): Promise<void> {
  const s = deps.strings
  await deps.showMessageBox({
    type: 'error',
    title: s.title,
    message: s.restoreFailed,
    buttons: [s.close],
    defaultId: 0,
    cancelId: 0
  })
}

/**
 * Resolve once the settings file is usable (`'ok'`) or the user chose to quit
 * (`'quit'`). Never writes unless the user chose restore or confirmed reset.
 */
export async function ensureSettingsUsableAtStartup(deps: RecoveryDeps): Promise<'ok' | 'quit'> {
  const s = deps.strings
  for (;;) {
    let state = deps.load()
    if (state.kind === 'unreadable') state = await retryUnreadable(deps, state)
    if (isUsable(state)) return 'ok'

    if (state.kind === 'unreadable') {
      const choice = await deps.showMessageBox({
        type: 'error',
        title: s.title,
        message: s.unreadableMessage,
        detail: fill(s.unreadableDetail, { code: state.code, path: deps.settingsPath }),
        buttons: [s.tryAgain, s.quit],
        defaultId: 0,
        cancelId: 1
      })
      if (choice === 1) return 'quit'
      continue
    }

    // Broken: the only case that offers to replace the file.
    const backup = deps.hasValidBackup()
    const buttons = [backup ? s.restoreBackup : s.reset, s.tryAgain, s.showInFolder, s.quit]
    const choice = await deps.showMessageBox({
      type: 'error',
      title: s.title,
      message: s.brokenMessage,
      detail: `${fill(s.brokenDetail, { path: deps.settingsPath })}\n\n${
        backup ? s.brokenDetailRestore : s.brokenDetailReset
      }`,
      buttons,
      defaultId: 1,
      cancelId: 3
    })
    if (choice === 3) return 'quit'
    if (choice === 2) deps.showInFolder(deps.settingsPath)
    if (choice !== 0) continue
    try {
      if (backup) deps.restoreFromBackup()
      else if (await confirmReset(deps)) deps.resetToDefaults()
    } catch {
      await reportWriteFailure(deps)
    }
  }
}

/**
 * The prompt for a settings file found broken while the app runs. Loops until
 * the file reads again, the in-memory configuration is written back, or the
 * user closes it (the app keeps working from memory and writes nothing).
 */
export async function promptBrokenSettingsAtRuntime(deps: RecoveryDeps): Promise<void> {
  const s = deps.strings
  for (;;) {
    if (deps.load().kind !== 'broken') return
    const choice = await deps.showMessageBox({
      type: 'warning',
      title: s.title,
      message: s.brokenMessage,
      detail: `${fill(s.brokenDetail, { path: deps.settingsPath })}\n\n${s.brokenRuntimeDetail}`,
      buttons: [s.restoreMemory, s.tryAgain, s.showInFolder, s.close],
      defaultId: 0,
      cancelId: 3
    })
    if (choice === 3) return
    if (choice === 2) deps.showInFolder(deps.settingsPath)
    if (choice !== 0) continue
    try {
      deps.restoreFromMemory()
      return
    } catch {
      await reportWriteFailure(deps)
    }
  }
}
