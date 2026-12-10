/**
 * `lastVersion` persistence in the app-global settings file. The field drives
 * the once-per-version About dialog, so a settings file written before it
 * existed must read back as `null` (never as `undefined`), and a malformed
 * value must not leak into the runtime.
 *
 * `theme` is covered here too: it is read before the main window is created, so
 * a hand-edited or legacy file must never be able to stop startup.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const SETTINGS = '/userData/appsettings.json'
const BACKUP = '/userData/appsettings.previous.json'

/** Writes to the settings file only; `allWrites` keeps every path, in order. */
const writes: Array<{ path: string; contents: string }> = []
const allWrites: Array<{ path: string; contents: string }> = []
const files = new Map<string, string>()
/** Paths whose next reads throw with this code (`EBUSY`, `EACCES`, …). */
const readErrors = new Map<string, string>()

vi.mock('electron', () => ({
  app: { getPath: () => '/userData' },
  ipcMain: { handle: vi.fn() }
}))

vi.mock('path', async (importOriginal) => {
  const actual = await importOriginal<typeof import('path')>()
  return { ...actual, join: (...parts: string[]) => actual.posix.join(...parts) }
})

vi.mock('fs', () => ({
  readFileSync: (path: string) => {
    const code = readErrors.get(path)
    const contents = files.get(path)
    if (code || contents === undefined) {
      const err = new Error(`${code ?? 'ENOENT'}: cannot open ${path}`) as NodeJS.ErrnoException
      err.code = code ?? 'ENOENT'
      throw err
    }
    return contents
  }
}))

// The narrow subpath, mirroring the module under test: pulling the barrel here
// would also pull the request domain, which is exactly what production avoids.
let failWrites = false

vi.mock('@fetchpier/core/atomic-write', () => ({
  atomicWriteFileSync: (path: string, contents: string) => {
    if (failWrites) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    allWrites.push({ path, contents })
    if (path === SETTINGS) writes.push({ path, contents })
    files.set(path, contents)
  }
}))

type Mod = typeof import('./appsettings.ipc')
let mod: Mod
let readAppSettings: Mod['readAppSettings']
let writeAppSettings: Mod['writeAppSettings']
let writeAppSettingsStrict: Mod['writeAppSettingsStrict']

// A fresh module per test: the session state (last good configuration, changes
// kept in memory) must not leak between cases.
beforeEach(async () => {
  writes.length = 0
  allWrites.length = 0
  files.clear()
  readErrors.clear()
  failWrites = false
  vi.resetModules()
  mod = await import('./appsettings.ipc')
  ;({ readAppSettings, writeAppSettings, writeAppSettingsStrict } = mod)
})

afterEach(() => {
  vi.restoreAllMocks()
})

function seed(settings: Record<string, unknown>): void {
  files.set(SETTINGS, JSON.stringify(settings))
}

function onDisk(): Record<string, unknown> {
  return JSON.parse(files.get(SETTINGS)!)
}

describe('readAppSettings — lastVersion', () => {
  it('defaults to null on a fresh install', () => {
    expect(readAppSettings().lastVersion).toBeNull()
  })

  it('defaults to null for a settings file written before the field existed', () => {
    seed({ zoomFactor: 1, language: 'en' })
    expect(readAppSettings().lastVersion).toBeNull()
  })

  it('preserves a stored version string', () => {
    seed({ lastVersion: '0.9.2' })
    expect(readAppSettings().lastVersion).toBe('0.9.2')
  })

  it.each([
    ['a number', 42],
    ['a boolean', true],
    ['an object', { v: 1 }]
  ])('sanitizes %s to null', (_label, value) => {
    seed({ lastVersion: value })
    expect(readAppSettings().lastVersion).toBeNull()
  })

  it('keeps an explicit null', () => {
    seed({ lastVersion: null })
    expect(readAppSettings().lastVersion).toBeNull()
  })
})

describe('writeAppSettings — lastVersion', () => {
  it('persists a new version and round-trips it', () => {
    seed({ lastVersion: null })
    const updated = writeAppSettings({ lastVersion: '1.0.0' })
    expect(updated.lastVersion).toBe('1.0.0')
    expect(writes).toHaveLength(1)
    expect(JSON.parse(writes[0].contents).lastVersion).toBe('1.0.0')
    expect(readAppSettings().lastVersion).toBe('1.0.0')
  })

  it('leaves lastVersion untouched when the patch omits it', () => {
    seed({ lastVersion: '0.9.2' })
    const updated = writeAppSettings({ zoomFactor: 1.5 })
    expect(updated.lastVersion).toBe('0.9.2')
  })
})

describe('readAppSettings — theme', () => {
  it('defaults to system on a fresh install', () => {
    expect(readAppSettings().theme).toBe('system')
  })

  it('defaults to system for a settings file written before the field existed', () => {
    seed({ zoomFactor: 1, language: 'en' })
    expect(readAppSettings().theme).toBe('system')
  })

  it('does not rewrite an existing settings file just to materialize the field', () => {
    seed({ zoomFactor: 1, language: 'en' })
    readAppSettings()
    expect(writes).toHaveLength(0)
  })

  it.each(['light', 'dark', 'system'])('preserves the stored preference %s', (value) => {
    seed({ theme: value })
    expect(readAppSettings().theme).toBe(value)
  })

  it.each([
    ['an unrecognised string', 'solarized'],
    ['an empty string', ''],
    ['a number', 1],
    ['a boolean', true],
    ['an object', { theme: 'dark' }],
    ['null', null]
  ])('resolves %s to system', (_label, value) => {
    seed({ theme: value })
    expect(readAppSettings().theme).toBe('system')
  })

  it('starts normally when the theme is out of range', () => {
    seed({ theme: 'neon', zoomFactor: 1.25 })
    const settings = readAppSettings()
    expect(settings.theme).toBe('system')
    expect(settings.zoomFactor).toBe(1.25)
  })
})

describe('writeAppSettings — theme', () => {
  it('round-trips a preference through the settings file', () => {
    seed({ theme: 'system' })
    const updated = writeAppSettings({ theme: 'dark' })
    expect(updated.theme).toBe('dark')
    expect(JSON.parse(writes[0].contents).theme).toBe('dark')
    expect(readAppSettings().theme).toBe('dark')
  })

  it('leaves the theme untouched when the patch omits it', () => {
    seed({ theme: 'light' })
    expect(writeAppSettings({ zoomFactor: 1.5 }).theme).toBe('light')
  })
})

// Hiding secrets in the response viewer is the safe default: anything that is not
// an explicit `false` keeps them hidden.
describe('hideSecretsInResponses', () => {
  it('defaults to true on a fresh install', () => {
    expect(readAppSettings().hideSecretsInResponses).toBe(true)
  })

  it('defaults to true for a settings file written before the field existed', () => {
    seed({ zoomFactor: 1, language: 'en' })
    expect(readAppSettings().hideSecretsInResponses).toBe(true)
  })

  it.each([
    ['a string', 'false'],
    ['a number', 0],
    ['null', null]
  ])('reads %s as true', (_label, value) => {
    seed({ hideSecretsInResponses: value })
    expect(readAppSettings().hideSecretsInResponses).toBe(true)
  })

  it('round-trips false through the settings file', () => {
    seed({})
    expect(writeAppSettings({ hideSecretsInResponses: false }).hideSecretsInResponses).toBe(false)
    expect(readAppSettings().hideSecretsInResponses).toBe(false)
    expect(writeAppSettings({ zoomFactor: 1.5 }).hideSecretsInResponses).toBe(false)
  })
})

// Requirement *Dynamic color themes* §5.3: the block is kept raw (normalized by
// its consumers) so reading never rewrites the file, and a write replaces the
// block as a whole while preserving every other field (CA-31).
describe('appearancePalettes', () => {
  const block = {
    schemaVersion: 1,
    light: { selected: 'ocean' },
    dark: {
      selected: 'custom',
      custom: { hue: 150, intensity: 70, surfaceTint: 0, brightness: 55 }
    }
  }

  it('is absent on a fresh install', () => {
    expect(readAppSettings().appearancePalettes).toBeUndefined()
  })

  it('reads back exactly what the file holds, unknown versions included, without rewriting it', () => {
    const future = { schemaVersion: 2, light: { selected: 'aurora' } }
    seed({ zoomFactor: 1, appearancePalettes: future })
    expect(readAppSettings().appearancePalettes).toEqual(future)
    expect(writes).toHaveLength(0)
  })

  it('survives a write of another field', () => {
    seed({ appearancePalettes: block })
    writeAppSettings({ zoomFactor: 1.25 })
    expect(onDisk().appearancePalettes).toEqual(block)
  })

  it('is replaced as a whole and leaves the other fields untouched', () => {
    seed({ zoomFactor: 1.5, theme: 'dark', appearancePalettes: block })
    const next = {
      schemaVersion: 1 as const,
      light: { selected: 'original' },
      dark: { selected: 'forest' }
    }
    writeAppSettingsStrict({ appearancePalettes: next })
    const written = onDisk()
    expect(written.appearancePalettes).toEqual(next)
    expect(written.zoomFactor).toBe(1.5)
    expect(written.theme).toBe('dark')
  })
})

describe('writeAppSettingsStrict', () => {
  it('reports a failed write instead of swallowing it', () => {
    seed({ zoomFactor: 1 })
    failWrites = true
    expect(() => writeAppSettingsStrict({ zoomFactor: 2 })).toThrow(/permission denied/)
    expect(onDisk().zoomFactor).toBe(1)
  })

  it('leaves the lenient writer lenient', () => {
    seed({ zoomFactor: 1 })
    failWrites = true
    expect(() => writeAppSettings({ zoomFactor: 2 })).not.toThrow()
  })
})

// ISS-0206: a settings file that exists but cannot be used is never written
// over, the app keeps working from the last configuration read, and the one
// backup is a copy of a file that parsed.
describe('a settings file that cannot be used', () => {
  const userSettings = {
    language: 'es',
    requestTimeoutSeconds: 99,
    proxy: { enabled: true, url: 'http://proxy.example.com:3128', username: 'u', password: 'p' },
    tls: { caCertificates: [{ file: 'ca.pem' }] }
  }

  it('creates a missing file on the first read, with no backup', () => {
    const settings = readAppSettings()
    expect(settings.language).toBe('en')
    expect(writes).toHaveLength(1)
    expect(files.has(BACKUP)).toBe(false)
  })

  it('initializes a file deleted while the app runs with the defaults, as at first run', () => {
    seed(userSettings)
    readAppSettings()
    files.delete(SETTINGS)
    const settings = readAppSettings()
    expect(settings.language).toBe('en')
    expect(settings.tls).toBeUndefined()
    expect(onDisk().language).toBe('en')
  })

  it.each(['EBUSY', 'EACCES', 'EIO'])(
    'leaves a file that cannot be read (%s) untouched on a window-state write',
    (code) => {
      seed(userSettings)
      const before = files.get(SETTINGS)
      readErrors.set(SETTINGS, code)
      writeAppSettings({ windowState: { width: 800, height: 600, isMaximized: false } })
      expect(allWrites).toHaveLength(0)
      expect(files.get(SETTINGS)).toBe(before)
    }
  )

  it('leaves a file that does not parse untouched, and never copies it to the backup', () => {
    files.set(SETTINGS, '{ "language": "es", ')
    writeAppSettings({ zoomFactor: 1.25 })
    expect(() => writeAppSettingsStrict({ zoomFactor: 1.5 })).toThrow(
      mod.AppSettingsUnavailableError
    )
    expect(allWrites).toHaveLength(0)
    expect(files.has(BACKUP)).toBe(false)
  })

  it.each([
    ['an array', '[1, 2]'],
    ['a string', '"settings"'],
    ['null', 'null']
  ])('treats a root that is %s as broken', (_label, text) => {
    files.set(SETTINGS, text)
    expect(mod.loadSettingsFile().kind).toBe('broken')
  })

  it('keeps sending with the last configuration read while the file is unreadable', () => {
    seed(userSettings)
    readAppSettings()
    readErrors.set(SETTINGS, 'EBUSY')
    const settings = readAppSettings()
    expect(settings.proxy.enabled).toBe(true)
    expect(settings.requestTimeoutSeconds).toBe(99)
    expect(settings.tls).toEqual(userSettings.tls)
  })

  it('applies a refused change for the session and writes it once the file reads again', () => {
    seed(userSettings)
    readAppSettings()
    readErrors.set(SETTINGS, 'EBUSY')
    expect(writeAppSettings({ requestTimeoutSeconds: 5 }).requestTimeoutSeconds).toBe(5)
    expect(readAppSettings().requestTimeoutSeconds).toBe(5)
    expect(mod.getAppSettingsSaveStatus()).toEqual({ unsaved: true, problem: 'unreadable' })
    expect(writes).toHaveLength(0)

    readErrors.clear()
    expect(mod.retryAppSettingsSave()).toEqual({ unsaved: false, problem: null })
    expect(onDisk()).toMatchObject({ requestTimeoutSeconds: 5, language: 'es' })
    expect((onDisk().proxy as { enabled: boolean }).enabled).toBe(true)
  })

  it('keeps a change whose write failed and reports it', () => {
    seed(userSettings)
    failWrites = true
    expect(() => writeAppSettings({ zoomFactor: 2 })).not.toThrow()
    expect(mod.getAppSettingsSaveStatus()).toEqual({ unsaved: true, problem: 'write-failed' })
    failWrites = false
    readAppSettings()
    expect(onDisk().zoomFactor).toBe(2)
  })

  it('refuses a strict write over an unreadable file and keeps nothing', () => {
    seed(userSettings)
    readErrors.set(SETTINGS, 'EACCES')
    expect(() => writeAppSettingsStrict({ tls: { caCertificates: [] } as never })).toThrow(
      mod.AppSettingsUnavailableError
    )
    expect(mod.getAppSettingsSaveStatus().unsaved).toBe(false)
    readErrors.clear()
    readAppSettings()
    expect(onDisk().tls).toEqual(userSettings.tls)
  })
})

describe('the backup of the previous valid configuration', () => {
  it('holds the file exactly as it was on disk before each successful write', () => {
    const original = JSON.stringify({ language: 'es', zoomFactor: 1.1 }, null, 4)
    files.set(SETTINGS, original)
    writeAppSettings({ zoomFactor: 1.5 })
    expect(allWrites.map((w) => w.path)).toEqual([BACKUP, SETTINGS])
    expect(files.get(BACKUP)).toBe(original)

    const second = files.get(SETTINGS)
    writeAppSettingsStrict({ theme: 'dark' })
    expect(files.get(BACKUP)).toBe(second)
  })

  it('is one file, replaced each time', () => {
    seed({ zoomFactor: 1 })
    writeAppSettings({ zoomFactor: 1.1 })
    writeAppSettings({ zoomFactor: 1.2 })
    const backupPaths = new Set(allWrites.filter((w) => w.path !== SETTINGS).map((w) => w.path))
    expect([...backupPaths]).toEqual([BACKUP])
  })

  it('does not write the settings file when the backup cannot be written', () => {
    seed({ zoomFactor: 1 })
    failWrites = true
    expect(() => writeAppSettingsStrict({ zoomFactor: 2 })).toThrow()
    expect(onDisk().zoomFactor).toBe(1)
  })

  it('restores a broken file from a valid backup, byte for byte', () => {
    const valid = JSON.stringify({ language: 'es' })
    files.set(BACKUP, valid)
    files.set(SETTINGS, '{ broken')
    expect(mod.hasValidBackup()).toBe(true)
    mod.restoreAppSettingsFromBackup()
    expect(files.get(SETTINGS)).toBe(valid)
    expect(files.has(BACKUP)).toBe(true)
  })

  it('refuses to restore from a backup that does not parse', () => {
    files.set(BACKUP, '{ also broken')
    files.set(SETTINGS, '{ broken')
    expect(mod.hasValidBackup()).toBe(false)
    expect(() => mod.restoreAppSettingsFromBackup()).toThrow()
    expect(files.get(SETTINGS)).toBe('{ broken')
  })

  it('resets to the defaults on request', () => {
    files.set(SETTINGS, '{ broken')
    mod.resetAppSettingsToDefaults()
    expect(onDisk()).toMatchObject({ language: 'en', requestTimeoutSeconds: 30 })
  })

  it('restores a file broken at runtime from the configuration held in memory', () => {
    seed({ language: 'es', zoomFactor: 1.1 })
    readAppSettings()
    files.set(SETTINGS, '{ broken')
    writeAppSettings({ zoomFactor: 1.3 })
    mod.restoreAppSettingsFromMemory()
    expect(onDisk()).toMatchObject({ language: 'es', zoomFactor: 1.3 })
    expect(mod.getAppSettingsSaveStatus().unsaved).toBe(false)
  })
})

describe('values of the wrong type', () => {
  it('never make the read or the lenient write throw, and the other fields survive', () => {
    seed({ language: 'es', updates: { intervalDays: 'x' } })
    expect(() => readAppSettings()).not.toThrow()
    expect(readAppSettings().language).toBe('es')
    expect(readAppSettings().updates.intervalDays).toBe(15)
    expect(() =>
      writeAppSettings({ windowState: { width: 1, height: 1, isMaximized: false } })
    ).not.toThrow()
    expect(onDisk().language).toBe('es')
  })

  it.each([
    ['updates', 'not an object'],
    ['proxy', 42],
    ['tls', 'x'],
    ['activityPanel', []],
    ['requestTimeoutSeconds', 'slow'],
    ['language', 3]
  ])('fall back field by field (%s)', (field, value) => {
    seed({ zoomFactor: 1.25, [field]: value })
    const settings = readAppSettings()
    expect(settings.zoomFactor).toBe(1.25)
    expect(mod.loadSettingsFile().kind).toBe('ok')
  })
})

describe('logging', () => {
  it('never carries text from the settings file', () => {
    const secret = 'hunter2sec'
    files.set(SETTINGS, `{ "proxy": { "password": ${secret}" } }`)
    const logged: string[] = []
    const capture = (...args: unknown[]): void => {
      logged.push(
        args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(' ')
      )
    }
    vi.spyOn(console, 'warn').mockImplementation(capture)
    vi.spyOn(console, 'error').mockImplementation(capture)
    vi.spyOn(console, 'log').mockImplementation(capture)

    readAppSettings()
    writeAppSettings({ zoomFactor: 1.5 })
    let thrown = ''
    try {
      writeAppSettingsStrict({ zoomFactor: 2 })
    } catch (err) {
      thrown = (err as Error).message
    }
    expect(logged.length).toBeGreaterThan(0)
    expect(logged.join('\n')).not.toContain(secret)
    expect(thrown).not.toContain(secret)
  })
})
