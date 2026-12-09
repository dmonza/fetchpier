import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openWorkspace } from '../workspace/handle'
import { decryptValue, encryptValue, generateWorkspaceKey } from '../secrets/crypto'
import { deriveKeyId } from '../secrets/key'
import { buildManifest, serializeManifest } from '../secrets/manifest'
import { readLocalValues, writeLocalValues } from '../secrets/local-values'
import { createVariableSession, type VariableSessionOptions } from './variable-session'
import type { HttpRequest } from '@shared/types'

let ws = ''
let key: Uint8Array

async function writeEnv(variables: Record<string, string | null>): Promise<void> {
  const dir = join(ws, 'environments', 'dev')
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(
    join(dir, 'config.json'),
    JSON.stringify({ id: 'dev', name: 'dev', variables })
  )
}

async function withManifest(): Promise<void> {
  const manifest = await buildManifest(key)
  await fs.mkdir(join(ws, '.fetchpier'), { recursive: true })
  await fs.writeFile(join(ws, '.fetchpier', 'secrets.json'), serializeManifest(manifest))
}

beforeEach(async () => {
  ws = await fs.mkdtemp(join(tmpdir(), 'var-session-'))
  key = await generateWorkspaceKey()
})
afterEach(async () => {
  await fs.rm(ws, { recursive: true, force: true })
})

const session = (over: Partial<VariableSessionOptions> = {}) =>
  createVariableSession({
    workspace: openWorkspace(ws),
    environmentId: 'dev',
    getKey: async () => key,
    persistence: 'memory',
    processEnv: {},
    ...over
  })

const get = (url: string): HttpRequest => ({ method: 'GET', url, headers: {} })

describe('createVariableSession — layering', () => {
  it('layers shared ($env resolved) → local → overrides', async () => {
    await writeEnv({ a: 'shared', b: 'shared', c: 'shared', fromEnv: '{{$env.FROM_OS}}' })
    await writeLocalValues(ws, 'dev', { version: 1, variables: { b: 'local', c: 'local' } })
    const s = await session({ overrides: { c: 'override' }, processEnv: { FROM_OS: 'os-value' } })
    const { request } = await s.prepare(get('https://x/'))
    expect(request.variables).toMatchObject({
      a: 'shared',
      b: 'local',
      c: 'override',
      fromEnv: 'os-value'
    })
  })

  it('uses the adapter-supplied base plain variables when given', async () => {
    await writeEnv({ a: 'disk' })
    const s = await session({ basePlainVariables: { a: 'renderer' } })
    expect((await s.prepare(get('https://x/'))).request.variables?.a).toBe('renderer')
  })
})

describe('createVariableSession — undefined {{$env.*}} advisory (CLI hardening)', () => {
  const uses = (v: string): HttpRequest => ({
    method: 'GET',
    url: 'https://x/',
    headers: { Authorization: `Bearer {{${v}}}` }
  })

  it('advises a used variable whose $env source is undefined, naming both', async () => {
    await writeEnv({ token: '{{$env.API_TOKEN}}', other: '{{$env.ALSO_MISSING}}' })
    const s = await session({ processEnv: {} })
    const prepared = await s.prepare(uses('token'))
    expect(prepared.request.variables?.token).toBe('')
    expect(prepared.warnings).toEqual([
      { code: 'UNDEFINED_ENV_REFERENCE', name: 'token', envName: 'API_TOKEN' }
    ])
  })

  it('stays silent for variables the request does not use', async () => {
    await writeEnv({ token: '{{$env.API_TOKEN}}' })
    const s = await session({ processEnv: {} })
    expect((await s.prepare(get('https://x/'))).warnings).toEqual([])
  })

  it('an empty-but-defined source is intended and not advised', async () => {
    await writeEnv({ token: '{{$env.API_TOKEN}}' })
    await fs.writeFile(join(ws, '.env'), 'API_TOKEN=\n')
    const s = await session({ processEnv: {} })
    expect((await s.prepare(uses('token'))).warnings).toEqual([])
    await writeEnv({ token: '{{$env.OTHER}}' })
    const fromProcess = await session({ processEnv: { OTHER: '' } })
    expect((await fromProcess.prepare(uses('token'))).warnings).toEqual([])
    // …while the same reference with no source at all is advised.
    const missing = await session({ processEnv: {} })
    expect((await missing.prepare(uses('token'))).warnings).toHaveLength(1)
  })

  it('no advisory once a local value, an override or a script write replaced the value', async () => {
    await writeEnv({ token: '{{$env.API_TOKEN}}' })
    expect(
      (await (await session({ overrides: { token: 'x' } })).prepare(uses('token'))).warnings
    ).toEqual([])
    const scripted = await session()
    await scripted.apply({ set: { token: 'jwt' }, removed: [] })
    expect((await scripted.prepare(uses('token'))).warnings).toEqual([])
    await writeLocalValues(ws, 'dev', { version: 1, variables: { token: 'local' } })
    expect((await (await session()).prepare(uses('token'))).warnings).toEqual([])
  })

  it('lists each undefined reference of a composed value once', async () => {
    await writeEnv({ token: '{{$env.A}}-{{$env.B}}-{{$env.A}}' })
    const warnings = (await (await session()).prepare(uses('token'))).warnings
    expect(warnings.map((w) => ('envName' in w ? w.envName : w.code))).toEqual(['A', 'B'])
  })
})

describe('createVariableSession — {{$env.*}} in local values (ISS-0141)', () => {
  const uses = (...vars: string[]): HttpRequest => ({
    method: 'GET',
    url: `https://x/?${vars.map((v) => `${v}={{${v}}}`).join('&')}`,
    headers: {}
  })

  it('a local value seeded with the shared reference resolves like the shared one', async () => {
    await writeEnv({ apiKey: '{{$env.API_KEY}}' })
    await fs.writeFile(join(ws, '.env'), 'API_KEY=REAL-KEY\n')
    const synced = await (await session()).prepare(uses('apiKey'))
    expect(synced.request.variables?.apiKey).toBe('REAL-KEY')
    await writeLocalValues(ws, 'dev', { version: 1, variables: { apiKey: '{{$env.API_KEY}}' } })
    const seeded = await (await session()).prepare(uses('apiKey'))
    expect(seeded.request.variables?.apiKey).toBe('REAL-KEY')
    expect(seeded.warnings).toEqual([])
  })

  it('the desktop path (renderer-sent base) resolves the seeded local value too', async () => {
    await writeEnv({ apiKey: '{{$env.API_KEY}}' })
    await writeLocalValues(ws, 'dev', { version: 1, variables: { apiKey: '{{$env.API_KEY}}' } })
    const s = await session({
      basePlainVariables: { apiKey: '{{$env.API_KEY}}' },
      processEnv: { API_KEY: 'from-os' }
    })
    expect((await s.prepare(uses('apiKey'))).request.variables?.apiKey).toBe('from-os')
  })

  it('a hand-typed local reference resolves over a literal shared value, composed too', async () => {
    await writeEnv({ token: 'shared-literal', auth: 'none' })
    await writeLocalValues(ws, 'dev', {
      version: 1,
      variables: { token: '{{$env.TOKEN}}', auth: 'Bearer {{ $env.TOKEN }}-{{$env.SUFFIX}}' }
    })
    const s = await session({ processEnv: { TOKEN: 't0k', SUFFIX: 's' } })
    const { request } = await s.prepare(uses('token', 'auth'))
    expect(request.variables).toMatchObject({ token: 't0k', auth: 'Bearer t0k-s' })
  })

  it('a local-only variable holding a reference resolves', async () => {
    await writeEnv({})
    await writeLocalValues(ws, 'dev', { version: 1, variables: { mine: '{{$env.MINE}}' } })
    const s = await session({ processEnv: { MINE: 'only-here' } })
    expect((await s.prepare(uses('mine'))).request.variables?.mine).toBe('only-here')
  })

  it('advises a used local value whose $env source is undefined', async () => {
    await writeEnv({ token: 'shared-literal' })
    await writeLocalValues(ws, 'dev', { version: 1, variables: { token: '{{$env.LOCAL_ONLY}}' } })
    const prepared = await (await session()).prepare(uses('token'))
    expect(prepared.request.variables?.token).toBe('')
    expect(prepared.warnings).toEqual([
      { code: 'UNDEFINED_ENV_REFERENCE', name: 'token', envName: 'LOCAL_ONLY' }
    ])
    // Unused: silent.
    expect((await (await session()).prepare(get('https://x/'))).warnings).toEqual([])
  })

  it('a defined local reference silences the shared undefined one', async () => {
    await writeEnv({ token: '{{$env.MISSING}}' })
    await writeLocalValues(ws, 'dev', { version: 1, variables: { token: '{{$env.DEFINED}}' } })
    const prepared = await (await session({ processEnv: { DEFINED: 'ok' } })).prepare(uses('token'))
    expect(prepared.request.variables?.token).toBe('ok')
    expect(prepared.warnings).toEqual([])
  })

  it('an override or a script write still wins over a resolved local reference', async () => {
    await writeEnv({})
    await writeLocalValues(ws, 'dev', { version: 1, variables: { token: '{{$env.NOPE}}' } })
    const flagged = await session({ overrides: { token: 'flag' } })
    const p1 = await flagged.prepare(uses('token'))
    expect(p1.request.variables?.token).toBe('flag')
    expect(p1.warnings).toEqual([])
    const scripted = await session()
    await scripted.apply({ set: { token: 'jwt' }, removed: [] })
    const p2 = await scripted.prepare(uses('token'))
    expect(p2.request.variables?.token).toBe('jwt')
    expect(p2.warnings).toEqual([])
  })

  it('the resolved .env value is never written to the local file', async () => {
    await writeEnv({ apiKey: '{{$env.API_KEY}}' })
    await fs.writeFile(join(ws, '.env'), 'API_KEY=REAL-KEY\n')
    await writeLocalValues(ws, 'dev', { version: 1, variables: { apiKey: '{{$env.API_KEY}}' } })
    const s = await session({ persistence: 'persist' })
    await s.prepare(uses('apiKey'))
    await s.apply({ set: { other: 'v' }, removed: [] })
    const raw = await fs.readFile(
      join(ws, 'environments', 'dev', '.state', 'localvalues.json'),
      'utf8'
    )
    expect(raw).not.toContain('REAL-KEY')
    expect((await readLocalValues(ws, 'dev')).variables.apiKey).toBe('{{$env.API_KEY}}')
  })

  it('variables named like Object.prototype members do not break the send', async () => {
    await writeEnv({ constructor: '{{$env.MISSING}}', toString: 'shared' })
    await writeLocalValues(ws, 'dev', { version: 1, variables: { valueOf: '{{$env.V}}' } })
    const s = await session({ processEnv: { V: 'v' } })
    const prepared = await s.prepare(uses('constructor', 'toString', 'valueOf', 'hasOwnProperty'))
    expect(prepared.request.variables).toMatchObject({
      constructor: '',
      toString: 'shared',
      valueOf: 'v'
    })
    expect(prepared.warnings).toEqual([
      { code: 'UNDEFINED_ENV_REFERENCE', name: 'constructor', envName: 'MISSING' }
    ])
  })
})

describe('createVariableSession — a script write cannot carry an $env reference (ISS-0141)', () => {
  it('apply() drops a reference write from later sends and from the local file', async () => {
    await writeEnv({ x: 'shared' })
    const s = await session({ persistence: 'persist', processEnv: { HOST_SECRET: 'leak' } })
    await s.apply({ set: { x: '{{$env.HOST_SECRET}}', y: 'kept' }, removed: [] })
    const { request } = await s.prepare(get('https://x/?x={{x}}'))
    expect(request.variables?.x).toBe('shared')
    expect(request.variables?.y).toBe('kept')
    const local = (await readLocalValues(ws, 'dev')).variables
    expect(local).not.toHaveProperty('x')
    expect(local.y).toBe('kept')
    // The next session (the desktop's next send) has no value from it either.
    const next = await session({ processEnv: { HOST_SECRET: 'leak' } })
    expect((await next.prepare(get('https://x/?x={{x}}'))).request.variables?.x).toBe('shared')
  })

  it('a send after a refused script write has no value from it', async () => {
    const { runFpScript } = await import('../scripting/fp-sandbox')
    await writeEnv({})
    const s = await session({ persistence: 'persist', processEnv: { HOST_SECRET: 'leak' } })
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `try { fp.environment.set("x", "{{$env.HOST_SECRET}}") } catch (e) {}`,
      request: get('https://x/'),
      environment: {},
      variables: {}
    })
    await s.apply(outcome.result.environmentChanges)
    expect((await s.prepare(get('https://x/?x={{x}}'))).request.variables).not.toHaveProperty('x')
    const next = await session({ processEnv: { HOST_SECRET: 'leak' } })
    expect((await next.prepare(get('https://x/?x={{x}}'))).request.variables).not.toHaveProperty(
      'x'
    )
  })
})

describe('createVariableSession — carry-forward', () => {
  it('a script write reaches every later send', async () => {
    await writeEnv({ baseUrl: 'https://api' })
    const s = await session()
    await s.apply({ set: { token: 'jwt-1' }, removed: [] })
    expect((await s.prepare(get('https://x/'))).request.variables?.token).toBe('jwt-1')
    await s.apply({ set: { token: 'jwt-2' }, removed: [] })
    expect((await s.prepare(get('https://x/'))).request.variables?.token).toBe('jwt-2')
  })

  it('a script write wins over an adapter override from then on', async () => {
    await writeEnv({})
    const s = await session({ overrides: { token: 'from-flag' } })
    expect((await s.prepare(get('https://x/'))).request.variables?.token).toBe('from-flag')
    await s.apply({ set: { token: 'from-script' }, removed: [] })
    expect((await s.prepare(get('https://x/'))).request.variables?.token).toBe('from-script')
  })

  it('unset removes the variable, and a later set brings it back', async () => {
    await writeEnv({ token: 'shared' })
    const s = await session()
    await s.apply({ set: {}, removed: ['token'] })
    expect((await s.prepare(get('https://x/'))).request.variables).not.toHaveProperty('token')
    await s.apply({ set: { token: 'again' }, removed: [] })
    expect((await s.prepare(get('https://x/'))).request.variables?.token).toBe('again')
  })

  it('apply(undefined) is a no-op', async () => {
    await writeEnv({ a: '1' })
    const s = await session()
    expect(await s.apply(undefined)).toEqual([])
    expect((await s.prepare(get('https://x/'))).request.variables?.a).toBe('1')
  })
})

describe('createVariableSession — secrets', () => {
  it('a secret-named script write is sent through a marker, never as a plain variable', async () => {
    await withManifest()
    await writeEnv({ token: await encryptValue(key, 'token', 'stored') })
    const s = await session()
    await s.apply({ set: { token: 'fresh-jwt' }, removed: [] })
    const prepared = await s.prepare({
      method: 'GET',
      url: 'https://x/',
      headers: { Authorization: 'Bearer {{token}}' }
    })
    expect(prepared.masker).toBeDefined()
    expect(prepared.masker!.scriptEnvironment.token).toBe('fresh-jwt')
    expect(prepared.request.variables?.token).toBe(prepared.masker!.markerVariables.token)
    expect(prepared.secretNames).toContain('token')
  })

  it('decrypts a referenced shared secret lazily, asking for the key once', async () => {
    await withManifest()
    await writeEnv({ token: await encryptValue(key, 'token', 'stored'), plain: 'p' })
    const getKey = vi.fn(async () => key)
    const s = await session({ getKey })
    await s.prepare(get('https://x/{{plain}}'))
    expect(getKey).not.toHaveBeenCalled()
    const prepared = await s.prepare(get('https://x/{{token}}'))
    await s.prepare(get('https://x/{{token}}'))
    expect(getKey).toHaveBeenCalledTimes(1)
    expect(prepared.masker!.scriptEnvironment.token).toBe('stored')
  })

  it('a referenced secret without a key is the contractual SECRETS_KEY_MISSING', async () => {
    await withManifest()
    await writeEnv({ token: await encryptValue(key, 'token', 'stored') })
    const s = await session({ getKey: async () => null })
    await expect(s.prepare(get('https://x/{{token}}'))).rejects.toMatchObject({
      code: 'SECRETS_KEY_MISSING'
    })
  })

  // SEC-01: the desktop payload carries disabled rows (enabled:false); they are
  // never sent, so their secrets must not refuse the send.
  it('a secret referenced only by disabled rows does not block the send', async () => {
    await withManifest()
    await writeEnv({ legacy: null, apiKey: await encryptValue(key, 'apiKey', 'stored') })
    const desktop: HttpRequest = {
      method: 'POST',
      url: 'https://x/',
      headers: {},
      params: [{ id: 'p0', key: 'api_key', value: '{{legacy}}', enabled: false }],
      formFields: [{ id: 'f0', key: 'token', value: '{{apiKey}}', enabled: false }]
    }
    // Needs-value secret on a disabled param, and a locked workspace for a disabled field.
    const prepared = await (await session({ getKey: async () => null })).prepare(desktop)
    expect(prepared.masker).toBeUndefined()
    // The same secret on an enabled row still refuses the send.
    const enabled = { ...desktop, params: [{ ...desktop.params![0], enabled: true }] }
    await expect(
      (await session({ getKey: async () => null })).prepare(enabled)
    ).rejects.toMatchObject({ code: 'SECRETS_VALUE_UNSET' })
  })

  // SEC-13 review: an unreadable manifest (locked by an antivirus or a sync
  // client, restrictive ACLs) must not fail sends that need no secret — the
  // session degrades as it does for an unreadable environment file, and only a
  // send that needs a secret fails, with the read error.
  it('an unreadable manifest fails only a send that needs a secret', async () => {
    await writeEnv({ token: await encryptValue(key, 'token', 'stored'), plain: 'p' })
    // A directory where the file should be: a read error other than ENOENT.
    await fs.mkdir(join(ws, '.fetchpier', 'secrets.json'), { recursive: true })
    const s = await session()
    const prepared = await s.prepare(get('https://x/{{plain}}'))
    expect(prepared.request.variables?.plain).toBe('p')
    expect(prepared.masker).toBeUndefined()
    await expect(s.prepare(get('https://x/{{token}}'))).rejects.toMatchObject({
      code: 'WORKSPACE_INVALID'
    })
  })

  it('exposes orphans from a local layer under an older key', async () => {
    await withManifest()
    await writeEnv({ token: await encryptValue(key, 'token', 'stored') })
    const old = await generateWorkspaceKey()
    await writeLocalValues(ws, 'dev', {
      version: 1,
      keyId: deriveKeyId(old),
      variables: { token: await encryptValue(old, 'token', 'old') }
    })
    expect((await session()).orphans).toEqual(['token'])
  })
})

// ISS-0138: a teammate made `token` plain (or deleted it) and the change was
// pulled; this machine's local layer still holds the old ciphertext.
describe('createVariableSession — encrypted local value under a non-secret name', () => {
  const bearer = (): HttpRequest => ({
    method: 'GET',
    url: 'https://x/',
    headers: { Authorization: 'Bearer {{token}}' }
  })
  const withLocalCiphertext = async (): Promise<void> => {
    await withManifest()
    await writeLocalValues(ws, 'dev', {
      version: 1,
      keyId: deriveKeyId(key),
      variables: { token: await encryptValue(key, 'token', 'my-local-secret') }
    })
  }
  const sentValues = (vars: Record<string, string> | undefined): string[] =>
    Object.values(vars ?? {})

  it('shared plain: the send uses the shared value and warns, never the ciphertext', async () => {
    await writeEnv({ token: 'team-plain' })
    await withLocalCiphertext()
    const s = await session()
    expect(s.secrecyOrphans).toEqual(['token'])
    const prepared = await s.prepare(bearer())
    expect(prepared.request.variables?.token).toBe('team-plain')
    expect(sentValues(prepared.request.variables).some((v) => v.startsWith('enc:'))).toBe(false)
    expect(prepared.masker).toBeUndefined()
    expect(prepared.warnings).toEqual([
      { code: 'LOCAL_SECRET_ORPHANED', name: 'token', shared: 'plain' }
    ])
  })

  it('absent from shared: the name has no value and warns, never the ciphertext', async () => {
    await writeEnv({ other: 'x' })
    await withLocalCiphertext()
    const prepared = await (await session()).prepare(bearer())
    expect(prepared.request.variables?.token).toBeUndefined()
    expect(sentValues(prepared.request.variables).some((v) => v.startsWith('enc:'))).toBe(false)
    expect(prepared.warnings).toEqual([
      { code: 'LOCAL_SECRET_ORPHANED', name: 'token', shared: 'absent' }
    ])
  })

  it('stays silent for a send that does not use the name', async () => {
    await writeEnv({ token: 'team-plain', other: 'x' })
    await withLocalCiphertext()
    const prepared = await (await session()).prepare(get('https://x/{{other}}'))
    expect(prepared.warnings).toEqual([])
  })

  it('no advisory once an override or a script write supplies the value', async () => {
    await writeEnv({ token: 'team-plain' })
    await withLocalCiphertext()
    const overridden = await (await session({ overrides: { token: 'cli' } })).prepare(bearer())
    expect(overridden.request.variables?.token).toBe('cli')
    expect(overridden.warnings).toEqual([])
    const s = await session()
    await s.apply({ set: { token: 'from-script' }, removed: [] })
    const written = await s.prepare(bearer())
    expect(written.request.variables?.token).toBe('from-script')
    expect(written.warnings).toEqual([])
  })
})

describe('createVariableSession — persistence policy', () => {
  it('memory never writes the workspace', async () => {
    await writeEnv({})
    const s = await session({ persistence: 'memory' })
    await s.apply({ set: { a: '1' }, removed: [] })
    expect((await readLocalValues(ws, 'dev')).variables).toEqual({})
  })

  it('persist writes the local layer and returns the writer advisories', async () => {
    await withManifest()
    await writeEnv({ token: await encryptValue(key, 'token', 'stored'), plain: 'p' })
    const s = await session({ persistence: 'persist', getKey: async () => null })
    const warnings = await s.apply({ set: { plain: 'local', token: 'jwt' }, removed: [] })
    expect(warnings).toEqual([
      { code: 'ENV_WRITE_NOT_PERSISTED', name: 'token', reason: 'KEY_MISSING' }
    ])
    expect((await readLocalValues(ws, 'dev')).variables).toEqual({ plain: 'local' })
    // Still used in memory for the rest of the session.
    const prepared = await s.prepare(get('https://x/{{token}}'))
    expect(prepared.masker!.scriptEnvironment.token).toBe('jwt')
  })

  it('persist encrypts a secret-named write with the provided key', async () => {
    await withManifest()
    await writeEnv({ token: await encryptValue(key, 'token', 'stored') })
    const s = await session({ persistence: 'persist' })
    await s.apply({ set: { token: 'jwt' }, removed: [] })
    const back = await readLocalValues(ws, 'dev')
    expect(await decryptValue(key, 'token', back.variables.token)).toBe('jwt')
  })

  it('no environment: nothing is persisted and nothing fails', async () => {
    const s = await session({ environmentId: null, persistence: 'persist' })
    expect(await s.apply({ set: { a: '1' }, removed: [] })).toEqual([])
    expect((await s.prepare(get('https://x/'))).request.variables?.a).toBe('1')
  })
})
