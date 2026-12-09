import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Stub electron.BrowserWindow.getAllWindows so the broadcast does not crash
// outside the desktop runtime. `vi.hoisted` lets a single mock function be
// shared between the module-level mock and individual tests that need to
// stage a list of fake BrowserWindow instances.
const { getAllWindowsMock } = vi.hoisted(() => ({
  getAllWindowsMock: vi.fn<() => unknown[]>(() => [])
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: getAllWindowsMock }
}))

// The store reaches core I/O through the workspace handle. Mock `openWorkspace`
// to return a settings façade backed by shared mock fns, so assertions can check
// the patch passed to `settings.update` (the path is captured by `openWorkspace`).
const { openWorkspaceMock, updateMock, loadCheckedMock } = vi.hoisted(() => {
  const updateMock = vi.fn()
  const loadCheckedMock = vi.fn()
  return {
    updateMock,
    loadCheckedMock,
    openWorkspaceMock: vi.fn((_path: string) => ({
      settings: { load: vi.fn(), loadChecked: loadCheckedMock, update: updateMock }
    }))
  }
})

vi.mock('@fetchpier/core', () => ({
  workspace: {
    DEFAULT_WORKSPACE_HTTP_SETTINGS: {
      httpVersion: 'auto',
      verifySsl: true,
      followRedirects: true,
      maxRedirects: 10,
      followAuthorizationOnRedirect: false,
      encodeUrl: true,
      disableCookieJar: false,
      binaryFileLimits: { warnBytes: 52428800, blockBytes: 104857600 }
    },
    openWorkspace: openWorkspaceMock,
    // Stand-in for core's validator: flags a non-integer maxRedirects only.
    sanitizeHttpSettings: (raw: Record<string, unknown>) => ({
      settings: raw,
      warnings: Number.isInteger(raw.maxRedirects ?? 0)
        ? []
        : [{ code: 'HTTP_SETTING_INVALID', field: 'maxRedirects' }]
    })
  }
}))

import {
  clearHttpSettingsCache,
  httpSettingsWarningsFor,
  loadHttpSettings,
  updateHttpSettings
} from './workspace-settings-store'

const RESULT = {
  httpVersion: 'auto' as const,
  verifySsl: true,
  followRedirects: true,
  maxRedirects: 10,
  followAuthorizationOnRedirect: false,
  encodeUrl: true,
  disableCookieJar: false,
  binaryFileLimits: { warnBytes: 1024, blockBytes: 2048 }
}

describe('workspace-settings-store — binaryFileLimits validation', () => {
  beforeEach(() => {
    updateMock.mockResolvedValue(RESULT)
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('persists a valid binaryFileLimits patch via the handle', async () => {
    await expect(
      updateHttpSettings('/ws', {
        binaryFileLimits: { warnBytes: 1024, blockBytes: 2048 }
      })
    ).resolves.toBeDefined()
    expect(openWorkspaceMock).toHaveBeenCalledWith('/ws')
    expect(updateMock).toHaveBeenCalledWith({
      binaryFileLimits: { warnBytes: 1024, blockBytes: 2048 }
    })
  })

  it('rejects negative warn/block thresholds', async () => {
    await expect(
      updateHttpSettings('/ws', {
        binaryFileLimits: { warnBytes: -1, blockBytes: 1024 }
      })
    ).rejects.toThrow(/≥ 0/)
    await expect(
      updateHttpSettings('/ws', {
        binaryFileLimits: { warnBytes: 1, blockBytes: -1 }
      })
    ).rejects.toThrow(/≥ 0/)
    expect(updateMock).not.toHaveBeenCalled()
  })

  it('rejects when warn > block', async () => {
    await expect(
      updateHttpSettings('/ws', {
        binaryFileLimits: { warnBytes: 2048, blockBytes: 1024 }
      })
    ).rejects.toThrow(/warnBytes must be ≤ blockBytes/)
    expect(updateMock).not.toHaveBeenCalled()
  })

  it('rejects non-finite values', async () => {
    await expect(
      updateHttpSettings('/ws', {
        binaryFileLimits: { warnBytes: Number.NaN, blockBytes: 1024 }
      })
    ).rejects.toThrow(/finite/)
  })
})

describe('workspace-settings-store — findings patch validation', () => {
  beforeEach(() => {
    updateMock.mockResolvedValue(RESULT)
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('persists a valid findings patch, unknown rule ids included (they may be a newer version’s)', async () => {
    const findings = {
      enabled: false,
      disabledRules: ['headers.csp-missing', 'future.rule'],
      certExpiryWarnDays: 0
    }
    await expect(updateHttpSettings('/ws', { findings })).resolves.toBeDefined()
    expect(updateMock).toHaveBeenCalledWith({ findings })
  })

  it.each([
    [{ enabled: 'no' }, /enabled/],
    [{ disabledRules: 'headers.csp-missing' }, /disabledRules/],
    [{ disabledRules: [1] }, /disabledRules/],
    [{ certExpiryWarnDays: -1 }, /certExpiryWarnDays/],
    [{ certExpiryWarnDays: 1.5 }, /certExpiryWarnDays/],
    [null, /findings/]
  ])('rejects %o', async (findings, message) => {
    await expect(updateHttpSettings('/ws', { findings: findings as never })).rejects.toThrow(
      message
    )
    expect(updateMock).not.toHaveBeenCalled()
  })
})

describe('workspace-settings-store — cross-window broadcast', () => {
  beforeEach(() => {
    updateMock.mockResolvedValue(RESULT)
  })

  afterEach(() => {
    vi.clearAllMocks()
    getAllWindowsMock.mockReturnValue([])
  })

  it('broadcasts workspace:httpSettingsChanged to every live window on update', async () => {
    const send1 = vi.fn()
    const send2 = vi.fn()
    const w1 = { isDestroyed: vi.fn(() => false), webContents: { send: send1 } }
    const w2 = { isDestroyed: vi.fn(() => false), webContents: { send: send2 } }
    getAllWindowsMock.mockReturnValue([w1, w2])

    const next = await updateHttpSettings('/ws', {
      binaryFileLimits: { warnBytes: 1024, blockBytes: 2048 }
    })

    expect(send1).toHaveBeenCalledTimes(1)
    expect(send1).toHaveBeenCalledWith('workspace:httpSettingsChanged', next)
    expect(send2).toHaveBeenCalledTimes(1)
    expect(send2).toHaveBeenCalledWith('workspace:httpSettingsChanged', next)
  })

  it('skips destroyed windows on broadcast', async () => {
    const sendLive = vi.fn()
    const sendDead = vi.fn()
    const live = { isDestroyed: vi.fn(() => false), webContents: { send: sendLive } }
    const dead = { isDestroyed: vi.fn(() => true), webContents: { send: sendDead } }
    getAllWindowsMock.mockReturnValue([live, dead])

    await updateHttpSettings('/ws', {
      binaryFileLimits: { warnBytes: 1024, blockBytes: 2048 }
    })

    expect(sendLive).toHaveBeenCalledTimes(1)
    expect(sendDead).not.toHaveBeenCalled()
  })
})

describe('workspace-settings-store — invalid http fields (ISS-0020)', () => {
  afterEach(() => {
    vi.clearAllMocks()
    clearHttpSettingsCache()
  })

  it('keeps the advisories of the loaded settings, and none for other settings objects', async () => {
    const warnings = [{ code: 'HTTP_SETTING_INVALID', field: 'maxRedirects' }]
    loadCheckedMock.mockResolvedValue({ settings: { ...RESULT }, warnings })
    const settings = await loadHttpSettings('/ws-iss-0020')
    expect(settings.maxRedirects).toBe(10)
    expect(loadCheckedMock).toHaveBeenCalledWith()
    expect(httpSettingsWarningsFor(settings)).toEqual(warnings)
    expect(httpSettingsWarningsFor({ ...RESULT })).toEqual([])
  })

  it('settings saved from the app carry no advisory', async () => {
    updateMock.mockResolvedValue({ ...RESULT })
    const next = await updateHttpSettings('/ws-iss-0020', { encodeUrl: false })
    expect(httpSettingsWarningsFor(next)).toEqual([])
  })

  it('rejects a patch with an invalid http field and writes nothing', async () => {
    await expect(updateHttpSettings('/ws', { maxRedirects: 2.5 })).rejects.toThrow(/maxRedirects/)
    expect(updateMock).not.toHaveBeenCalled()
  })
})
