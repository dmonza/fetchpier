import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  loadHttpSettings,
  loadHttpSettingsChecked,
  loadHttpSettingsStrict,
  sanitizeHttpSettings,
  updateHttpSettings
} from './settings-store'
import { DEFAULT_WORKSPACE_HTTP_SETTINGS } from './defaults'

describe('sanitizeHttpSettings (ISS-0020)', () => {
  it('keeps every valid value and reports nothing', () => {
    const http = {
      httpVersion: 'http2',
      verifySsl: false,
      followRedirects: false,
      maxRedirects: 0,
      followAuthorizationOnRedirect: true,
      encodeUrl: false,
      disableCookieJar: true
    }
    const { settings, warnings } = sanitizeHttpSettings(http)
    expect(settings).toEqual({ ...DEFAULT_WORKSPACE_HTTP_SETTINGS, ...http })
    expect(warnings).toEqual([])
  })

  it('treats an absent block or absent fields as defaults, silently', () => {
    expect(sanitizeHttpSettings(undefined)).toEqual({
      settings: DEFAULT_WORKSPACE_HTTP_SETTINGS,
      warnings: []
    })
    expect(sanitizeHttpSettings({ maxRedirects: undefined }).warnings).toEqual([])
  })

  it.each([
    ['a numeric string', '5'],
    ['a fraction', 2.5],
    ['a negative number', -1],
    ['NaN-like null', null],
    ['a boolean', true]
  ])('maxRedirects as %s falls back to the default and is named', (_label, value) => {
    const { settings, warnings } = sanitizeHttpSettings({
      followRedirects: true,
      maxRedirects: value
    })
    expect(settings.maxRedirects).toBe(DEFAULT_WORKSPACE_HTTP_SETTINGS.maxRedirects)
    expect(settings.followRedirects).toBe(true)
    expect(warnings).toEqual([{ code: 'HTTP_SETTING_INVALID', field: 'maxRedirects' }])
  })

  it('accepts a large integer maxRedirects', () => {
    expect(sanitizeHttpSettings({ maxRedirects: 50 }).settings.maxRedirects).toBe(50)
  })

  it.each([
    'verifySsl',
    'followRedirects',
    'followAuthorizationOnRedirect',
    'encodeUrl',
    'disableCookieJar'
  ] as const)('%s must be a boolean ("true" is not)', (field) => {
    const { settings, warnings } = sanitizeHttpSettings({ [field]: 'true' })
    expect(settings[field]).toBe(DEFAULT_WORKSPACE_HTTP_SETTINGS[field])
    expect(warnings).toEqual([{ code: 'HTTP_SETTING_INVALID', field }])
  })

  it('httpVersion must be one of its values', () => {
    const { settings, warnings } = sanitizeHttpSettings({ httpVersion: 'HTTP/3' })
    expect(settings.httpVersion).toBe('auto')
    expect(warnings).toEqual([{ code: 'HTTP_SETTING_INVALID', field: 'httpVersion' }])
  })

  it.each([
    ['an array', []],
    ['a string', 'http'],
    ['null', null]
  ])('a block that is %s gives every default and one advisory for http', (_l, value) => {
    expect(sanitizeHttpSettings(value)).toEqual({
      settings: DEFAULT_WORKSPACE_HTTP_SETTINGS,
      warnings: [{ code: 'HTTP_SETTING_INVALID', field: 'http' }]
    })
  })

  it('reports each invalid field once, in a stable order, and never the value', () => {
    const { warnings } = sanitizeHttpSettings({
      maxRedirects: 'secret-ish',
      verifySsl: 'nope',
      httpVersion: 3
    })
    expect(warnings.map((w) => w.field)).toEqual(['httpVersion', 'verifySsl', 'maxRedirects'])
    expect(JSON.stringify(warnings)).not.toContain('secret-ish')
    expect(JSON.stringify(warnings)).not.toContain('nope')
  })

  it('passes the tls, binaryFileLimits and findings sub-blocks through unchanged', () => {
    const tls = { caCertificates: [], clientCertificates: [] }
    const binaryFileLimits = { warnBytes: 1, blockBytes: 2 }
    const findings = { enabled: 'odd' }
    const { settings, warnings } = sanitizeHttpSettings({ tls, binaryFileLimits, findings })
    expect(settings.tls).toEqual(tls)
    expect(settings.binaryFileLimits).toEqual(binaryFileLimits)
    expect(settings.findings).toEqual(findings)
    expect(warnings).toEqual([])
  })
})

describe('settings loaders (ISS-0020)', () => {
  let ws: string
  const write = (content: unknown): Promise<void> =>
    fs
      .mkdir(join(ws, '.fetchpier'), { recursive: true })
      .then(() => fs.writeFile(join(ws, '.fetchpier', 'settings.json'), JSON.stringify(content)))

  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), 'fp-settings-'))
  })
  afterEach(() => {
    rmSync(ws, { recursive: true, force: true })
  })

  it('lenient and strict loads never hand an invalid maxRedirects to the caller', async () => {
    await write({ http: { followRedirects: true, maxRedirects: '5' } })
    expect((await loadHttpSettings(ws)).maxRedirects).toBe(10)
    expect((await loadHttpSettingsStrict(ws)).maxRedirects).toBe(10)
  })

  it('the checked load returns the advisories with the settings, strict or not', async () => {
    await write({ http: { maxRedirects: 2.5 } })
    for (const strict of [false, true]) {
      const checked = await loadHttpSettingsChecked(ws, { strict })
      expect(checked.settings.maxRedirects).toBe(10)
      expect(checked.warnings).toEqual([{ code: 'HTTP_SETTING_INVALID', field: 'maxRedirects' }])
    }
  })

  it('the strict checked load still refuses an unparseable file', async () => {
    await fs.mkdir(join(ws, '.fetchpier'), { recursive: true })
    await fs.writeFile(join(ws, '.fetchpier', 'settings.json'), '{ nope')
    await expect(loadHttpSettingsChecked(ws, { strict: true })).rejects.toMatchObject({
      code: 'WORKSPACE_INVALID'
    })
    expect(await loadHttpSettingsChecked(ws)).toEqual({
      settings: DEFAULT_WORKSPACE_HTTP_SETTINGS,
      warnings: []
    })
  })

  it('a save writes the default in place of an invalid value and keeps other keys', async () => {
    await write({ version: 1, other: 'kept', http: { maxRedirects: '5', verifySsl: false } })
    const next = await updateHttpSettings(ws, { encodeUrl: false })
    expect(next.maxRedirects).toBe(10)
    const onDisk = JSON.parse(await fs.readFile(join(ws, '.fetchpier', 'settings.json'), 'utf-8'))
    expect(onDisk.other).toBe('kept')
    expect(onDisk.http.maxRedirects).toBe(10)
    expect(onDisk.http.verifySsl).toBe(false)
    expect(onDisk.http.encodeUrl).toBe(false)
  })
})
