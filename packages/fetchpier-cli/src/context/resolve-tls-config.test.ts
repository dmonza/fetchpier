import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveTlsConfig } from './resolve-tls-config'
import { CliError } from '../errors'
import { EXIT } from '../exit-codes'

/**
 * Security finding P1-1 — the `--tls-config` / `FETCHPIER_TLS_CONFIG` file: TLS
 * material for one run, in the workspace's `tls` block format, with its files
 * next to it. The file may carry a literal passphrase, so no error ever quotes
 * its content.
 */

const PASSPHRASE = 'literal-pass-77c1'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fp-tls-config-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const write = (name: string, content: unknown): string => {
  const path = join(dir, name)
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content))
  return path
}

const cert = (over: Record<string, unknown> = {}) => ({
  host: 'api.example.com',
  type: 'pem',
  certFile: 'client.crt',
  keyFile: 'client.key',
  ...over
})

/** Run the resolver expecting a usage error; return its message. */
async function usageError(input: Parameters<typeof resolveTlsConfig>[0]): Promise<string> {
  try {
    await resolveTlsConfig(input)
  } catch (err) {
    expect(err).toBeInstanceOf(CliError)
    expect((err as CliError).exitCode).toBe(EXIT.USAGE)
    return (err as CliError).message
  }
  throw new Error('expected a usage error')
}

describe('resolveTlsConfig', () => {
  it('returns nothing when neither the flag nor the variable is set', async () => {
    expect(await resolveTlsConfig({ env: {}, cwd: dir })).toBeUndefined()
  })

  it('reads the file the variable names, and lets the flag win over it', async () => {
    const fromEnv = write('env.json', { clientCertificates: [cert({ host: 'env.example.com' })] })
    const fromFlag = write('flag.json', {
      clientCertificates: [cert({ host: 'flag.example.com' })]
    })

    const viaEnv = await resolveTlsConfig({ env: { FETCHPIER_TLS_CONFIG: fromEnv }, cwd: dir })
    expect(viaEnv?.material.settings.clientCertificates[0].host).toBe('env.example.com')

    const both = await resolveTlsConfig({
      flag: fromFlag,
      env: { FETCHPIER_TLS_CONFIG: fromEnv },
      cwd: dir
    })
    expect(both?.material.settings.clientCertificates[0].host).toBe('flag.example.com')
  })

  it('resolves a relative path against the working directory; files live next to the file', async () => {
    mkdirSync(join(dir, 'local-tls'))
    writeFileSync(
      join(dir, 'local-tls', 'tls.json'),
      JSON.stringify({ clientCertificates: [cert()] })
    )

    const resolved = await resolveTlsConfig({ flag: 'local-tls/tls.json', env: {}, cwd: dir })

    expect(resolved?.material.certsDir).toBe(join(dir, 'local-tls'))
  })

  it('fills the fields the workspace format requires and a hand-written file may omit', async () => {
    const path = write('tls.json', { clientCertificates: [cert()] })

    const resolved = await resolveTlsConfig({ flag: path, env: {}, cwd: dir })

    expect(resolved?.material.settings).toEqual({
      caCertificates: [],
      clientCertificates: [
        {
          id: 'run-client-1',
          host: 'api.example.com',
          port: null,
          type: 'pem',
          certFile: 'client.crt',
          keyFile: 'client.key',
          passphrase: null,
          disabled: false
        }
      ]
    })
  })

  it('keeps what the file states, CAs included', async () => {
    const path = write('tls.json', {
      clientCertificates: [
        cert({
          id: 'mine',
          port: 8443,
          type: 'pfx',
          pfxFile: 'id.pfx',
          passphrase: '{{p}}',
          disabled: true
        })
      ],
      caCertificates: [{ id: 'corp', file: 'corp.pem' }]
    })

    const resolved = await resolveTlsConfig({ flag: path, env: {}, cwd: dir })

    expect(resolved?.material.settings.clientCertificates[0]).toMatchObject({
      id: 'mine',
      port: 8443,
      type: 'pfx',
      pfxFile: 'id.pfx',
      passphrase: '{{p}}',
      disabled: true
    })
    expect(resolved?.material.settings.caCertificates).toEqual([{ id: 'corp', file: 'corp.pem' }])
  })

  it('names the source and the path when the file does not exist', async () => {
    const missing = join(dir, 'nope.json')
    expect(await usageError({ flag: missing, env: {}, cwd: dir })).toContain('--tls-config')
    const viaEnv = await usageError({ env: { FETCHPIER_TLS_CONFIG: missing }, cwd: dir })
    expect(viaEnv).toContain('FETCHPIER_TLS_CONFIG')
    expect(viaEnv).toContain(missing)
  })

  it('never quotes the file when it is not valid JSON', async () => {
    // The parser's own message quotes the text around the error — here, a
    // literal passphrase.
    const path = write('tls.json', `{ "clientCertificates": [ { "passphrase": ${PASSPHRASE} } ] }`)

    const message = await usageError({ flag: path, env: {}, cwd: dir })

    expect(message).toContain('not valid JSON')
    expect(message).not.toContain(PASSPHRASE)
  })

  it.each([
    ['not an object', []],
    ['a list that is not a list', { clientCertificates: {} }],
    ['an entry without a host', { clientCertificates: [cert({ host: '' })] }],
    ['an unknown certificate type', { clientCertificates: [cert({ type: 'jks' })] }],
    ['a port that is not a port', { clientCertificates: [cert({ port: 'any' })] }],
    ['a PEM entry without its key file', { clientCertificates: [cert({ keyFile: undefined })] }],
    ['a PFX entry without its file', { clientCertificates: [cert({ type: 'pfx' })] }],
    ['a passphrase that is not text', { clientCertificates: [cert({ passphrase: 42 })] }],
    ['a file name that is a path', { clientCertificates: [cert({ certFile: '../client.crt' })] }],
    ['a CA without its file', { caCertificates: [{ id: 'corp' }] }]
  ])('refuses %s, without quoting the file', async (_case, content) => {
    const path = write('tls.json', {
      ...(content as object),
      ...(Array.isArray(content) ? {} : { note: PASSPHRASE })
    })
    const message = await usageError({
      flag: Array.isArray(content) ? write('list.json', content) : path,
      env: {},
      cwd: dir
    })
    expect(message).toContain('--tls-config')
    expect(message).not.toContain(PASSPHRASE)
  })
})

/**
 * ISS-0149 — a file that holds no TLS list, unknown keys or the settings-file
 * wrapper is still accepted (the workspace block is just as lenient; refusing it
 * would change the file contract), but the run is told, naming the file and the
 * keys and never a value.
 */
describe('resolveTlsConfig advisories', () => {
  const pfx = { host: 'api.example.com', type: 'pfx', pfxFile: 'ci.pfx', passphrase: PASSPHRASE }
  const EMPTY = { clientCertificates: [], caCertificates: [] }

  const resolveFile = async (content: unknown) => {
    const path = write('tls.json', content)
    const resolved = await resolveTlsConfig({ flag: path, env: {}, cwd: dir })
    if (!resolved) throw new Error('expected run material')
    for (const a of resolved.advisories) {
      expect(a.startsWith(`--tls-config: ${path}: `)).toBe(true)
      expect(a).not.toContain(PASSPHRASE)
    }
    return { path, ...resolved }
  }

  it.each([
    ['client certificates only', { clientCertificates: [cert()] }],
    ['CAs only', { caCertificates: [{ file: 'corp.pem' }] }],
    ['both lists, empty', { clientCertificates: [], caCertificates: [] }]
  ])('gives none for a file with %s', async (_case, content) => {
    expect((await resolveFile(content)).advisories).toEqual([])
  })

  it('says an empty object holds no TLS material, and keeps it an empty block', async () => {
    const { advisories, material } = await resolveFile({})

    expect(material.settings).toEqual(EMPTY)
    expect(advisories).toHaveLength(1)
    expect(advisories[0]).toContain('no TLS material')
    expect(advisories[0]).toContain('"clientCertificates"')
    expect(advisories[0]).toContain('"caCertificates"')
  })

  it('points at the "tls" wrapper copied from the settings file, without calling it unknown', async () => {
    const { advisories, material } = await resolveFile({ tls: { clientCertificates: [pfx] } })

    expect(material.settings).toEqual(EMPTY)
    expect(advisories).toHaveLength(2)
    expect(advisories[0]).toContain('no TLS material')
    expect(advisories[1]).toContain('wrapped in "tls"')
    expect(advisories[1]).toContain('top level')
    expect(advisories.join('\n')).not.toContain('unknown')
  })

  it('names a misspelled list as an unknown key', async () => {
    const { advisories, material } = await resolveFile({ clientCertificate: [pfx] })

    expect(material.settings).toEqual(EMPTY)
    expect(advisories).toHaveLength(2)
    expect(advisories[0]).toContain('no TLS material')
    expect(advisories[1]).toContain('unknown key "clientCertificate"')
  })

  it('reports each case once for a settings-shaped file with a top-level "tls"', async () => {
    const { advisories } = await resolveFile({
      timeoutMs: 30000,
      followRedirects: true,
      tls: { caCertificates: [{ file: 'corp.pem' }] }
    })

    expect(advisories).toHaveLength(3)
    expect(advisories[0]).toContain('no TLS material')
    expect(advisories[1]).toContain('unknown keys "timeoutMs", "followRedirects"')
    expect(advisories[1]).not.toContain('"tls"')
    expect(advisories[2]).toContain('wrapped in "tls"')
  })

  it('points at "http.tls" for a whole workspace settings file', async () => {
    const { advisories } = await resolveFile({
      version: 1,
      http: { timeoutMs: 30000, tls: { clientCertificates: [pfx] } }
    })

    expect(advisories).toHaveLength(3)
    expect(advisories[0]).toContain('no TLS material')
    expect(advisories[1]).toContain('unknown key "version"')
    expect(advisories[1]).not.toContain('"http"')
    expect(advisories[2]).toContain('wrapped in "http.tls"')
  })

  it('treats a "tls" or "http" member that holds no block as an ordinary unknown key', async () => {
    const { advisories } = await resolveFile({
      caCertificates: [],
      tls: 'yes',
      http: { timeoutMs: 1 }
    })

    expect(advisories).toEqual([expect.stringContaining('unknown keys "tls", "http"')])
  })

  it('names an unknown key next to a valid list, never its value', async () => {
    const { advisories, material } = await resolveFile({
      clientCertificates: [cert()],
      note: PASSPHRASE
    })

    expect(material.settings.clientCertificates).toHaveLength(1)
    expect(advisories).toEqual([expect.stringContaining('unknown key "note"')])
  })

  it('escapes control characters in a key name and cuts a very long one', async () => {
    const long = 'k'.repeat(200)
    const { advisories } = await resolveFile({ caCertificates: [], '\u001b[31mred': 1, [long]: 2 })

    expect(advisories).toHaveLength(1)
    expect(advisories[0]).not.toContain('\u001b')
    expect(advisories[0]).toContain('\\u001b[31mred')
    expect(advisories[0]).not.toContain(long)
    expect(advisories[0]).toContain(`"${'k'.repeat(64)}…"`)
  })

  it('names the variable when the file comes from FETCHPIER_TLS_CONFIG', async () => {
    const path = write('env.json', {})
    const resolved = await resolveTlsConfig({ env: { FETCHPIER_TLS_CONFIG: path }, cwd: dir })

    expect(resolved?.advisories).toEqual([
      expect.stringMatching(new RegExp(`^FETCHPIER_TLS_CONFIG: .*env\\.json: no TLS material`))
    ])
  })
})
