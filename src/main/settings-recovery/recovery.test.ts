import { describe, expect, it, vi } from 'vitest'
import type { SettingsFileState } from '../ipc/appsettings.ipc'
import {
  AUTO_RETRY_ATTEMPTS,
  ensureSettingsUsableAtStartup,
  promptBrokenSettingsAtRuntime,
  type MessageBoxRequest,
  type RecoveryDeps
} from './recovery'
import { RECOVERY_STRINGS } from './strings'

const s = RECOVERY_STRINGS.en
const OK: SettingsFileState = { kind: 'ok', parsed: {}, text: '{}' }
const BROKEN: SettingsFileState = { kind: 'broken' }
const BUSY: SettingsFileState = { kind: 'unreadable', code: 'EBUSY' }

/**
 * `states` are returned by successive loads (the last one repeats);
 * `answers` pick buttons by label, in order.
 */
function harness(
  states: SettingsFileState[],
  answers: string[],
  opts: { backup?: boolean } = {}
): { deps: RecoveryDeps; boxes: MessageBoxRequest[] } {
  const boxes: MessageBoxRequest[] = []
  let i = 0
  const deps: RecoveryDeps = {
    load: vi.fn(() => states[Math.min(i++, states.length - 1)]),
    hasValidBackup: vi.fn(() => opts.backup ?? false),
    restoreFromBackup: vi.fn(),
    resetToDefaults: vi.fn(),
    restoreFromMemory: vi.fn(),
    showMessageBox: vi.fn(async (request: MessageBoxRequest) => {
      boxes.push(request)
      const label = answers.shift()
      if (label === undefined) throw new Error(`unexpected dialog: ${request.message}`)
      const index = request.buttons.indexOf(label)
      if (index < 0) throw new Error(`no button "${label}" in [${request.buttons.join(', ')}]`)
      return index
    }),
    showInFolder: vi.fn(),
    sleep: vi.fn(async () => {}),
    settingsPath: '/userData/appsettings.json',
    strings: s
  }
  return { deps, boxes }
}

describe('ensureSettingsUsableAtStartup', () => {
  it('starts without a dialog when the file reads or is missing', async () => {
    for (const state of [OK, { kind: 'missing' } as const]) {
      const { deps, boxes } = harness([state], [])
      await expect(ensureSettingsUsableAtStartup(deps)).resolves.toBe('ok')
      expect(boxes).toHaveLength(0)
    }
  })

  it('retries an unreadable file by itself before asking, and starts if it frees up', async () => {
    const { deps, boxes } = harness([BUSY, BUSY, OK], [])
    await expect(ensureSettingsUsableAtStartup(deps)).resolves.toBe('ok')
    expect(boxes).toHaveLength(0)
    expect(deps.sleep).toHaveBeenCalledTimes(2)
  })

  it('offers only try again and quit for an unreadable file, and writes nothing', async () => {
    const { deps, boxes } = harness([BUSY], [s.quit])
    await expect(ensureSettingsUsableAtStartup(deps)).resolves.toBe('quit')
    expect(deps.load).toHaveBeenCalledTimes(AUTO_RETRY_ATTEMPTS + 1)
    expect(boxes[0].buttons).toEqual([s.tryAgain, s.quit])
    expect(boxes[0].detail).toContain('EBUSY')
    expect(boxes[0].detail).toContain('/userData/appsettings.json')
    expect(deps.hasValidBackup).not.toHaveBeenCalled()
    expect(deps.restoreFromBackup).not.toHaveBeenCalled()
    expect(deps.resetToDefaults).not.toHaveBeenCalled()
  })

  it('starts after try again once the file reads', async () => {
    const states = [...Array(AUTO_RETRY_ATTEMPTS + 1).fill(BUSY), OK]
    const { deps } = harness(states, [s.tryAgain])
    await expect(ensureSettingsUsableAtStartup(deps)).resolves.toBe('ok')
  })

  it('offers restore, not reset, for a broken file with a valid backup', async () => {
    const { deps, boxes } = harness([BROKEN, OK], [s.restoreBackup], { backup: true })
    await expect(ensureSettingsUsableAtStartup(deps)).resolves.toBe('ok')
    expect(boxes[0].buttons).toEqual([s.restoreBackup, s.tryAgain, s.showInFolder, s.quit])
    expect(deps.restoreFromBackup).toHaveBeenCalledTimes(1)
    expect(deps.resetToDefaults).not.toHaveBeenCalled()
  })

  it('offers reset, after a confirmation naming what is lost, when there is no valid backup', async () => {
    const { deps, boxes } = harness([BROKEN, OK], [s.reset, s.resetConfirm])
    await expect(ensureSettingsUsableAtStartup(deps)).resolves.toBe('ok')
    expect(boxes[0].buttons).toEqual([s.reset, s.tryAgain, s.showInFolder, s.quit])
    expect(boxes[1].detail).toMatch(/proxy/i)
    expect(boxes[1].detail).toMatch(/certificates/i)
    expect(boxes[1].detail).toMatch(/palettes/i)
    expect(deps.resetToDefaults).toHaveBeenCalledTimes(1)
  })

  it('does not reset when the confirmation is cancelled', async () => {
    const { deps } = harness([BROKEN], [s.reset, s.cancel, s.quit])
    await expect(ensureSettingsUsableAtStartup(deps)).resolves.toBe('quit')
    expect(deps.resetToDefaults).not.toHaveBeenCalled()
  })

  it('shows the file in its folder and asks again', async () => {
    const { deps } = harness([BROKEN], [s.showInFolder, s.quit])
    await expect(ensureSettingsUsableAtStartup(deps)).resolves.toBe('quit')
    expect(deps.showInFolder).toHaveBeenCalledWith('/userData/appsettings.json')
  })

  it('starts after try again once the file was repaired by hand', async () => {
    const { deps } = harness([BROKEN, OK], [s.tryAgain])
    await expect(ensureSettingsUsableAtStartup(deps)).resolves.toBe('ok')
    expect(deps.restoreFromBackup).not.toHaveBeenCalled()
  })

  it('reports a failed restore and asks again', async () => {
    const { deps, boxes } = harness([BROKEN], [s.restoreBackup, s.close, s.quit], { backup: true })
    vi.mocked(deps.restoreFromBackup).mockImplementation(() => {
      throw new Error('EACCES')
    })
    await expect(ensureSettingsUsableAtStartup(deps)).resolves.toBe('quit')
    expect(boxes[1].message).toBe(s.restoreFailed)
  })
})

describe('promptBrokenSettingsAtRuntime', () => {
  it('writes back the configuration held in memory on restore', async () => {
    const { deps, boxes } = harness([BROKEN], [s.restoreMemory])
    await promptBrokenSettingsAtRuntime(deps)
    expect(boxes[0].buttons).toEqual([s.restoreMemory, s.tryAgain, s.showInFolder, s.close])
    expect(deps.restoreFromMemory).toHaveBeenCalledTimes(1)
    expect(deps.restoreFromBackup).not.toHaveBeenCalled()
  })

  it('writes nothing when closed', async () => {
    const { deps } = harness([BROKEN], [s.close])
    await promptBrokenSettingsAtRuntime(deps)
    expect(deps.restoreFromMemory).not.toHaveBeenCalled()
    expect(deps.resetToDefaults).not.toHaveBeenCalled()
  })

  it('ends without a dialog once the file reads again', async () => {
    const { deps, boxes } = harness([BROKEN, OK], [s.tryAgain])
    await promptBrokenSettingsAtRuntime(deps)
    expect(boxes).toHaveLength(1)
  })
})
