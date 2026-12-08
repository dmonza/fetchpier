import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getLocal, type Mockttp } from 'mockttp'
import { execute } from './execute'
import { DEFAULT_WORKSPACE_HTTP_SETTINGS } from '../workspace/defaults'
import { createSecretMasker, mintExecutionNonce } from '../secrets/markers'
import type { HttpRequest } from '@shared/types'

// ISS-0025 — within one send the post-response script reads the environment the
// pre-request script left, and every value a secret-named variable held during the
// send stays masked (script output, response, cookie snapshot URLs).

let server: Mockttp
beforeAll(async () => {
  server = getLocal()
  await server.start()
})
afterAll(async () => {
  await server.stop()
})

const base = { environmentId: null, workspaceSettings: DEFAULT_WORKSPACE_HTTP_SETTINGS }

let seq = 0
async function okEndpoint(): Promise<string> {
  const path = `/ok-${++seq}`
  await server.forGet(path).thenReply(200, 'ok')
  return `${server.url}${path}`
}

function logsOf(result: Awaited<ReturnType<typeof execute>>, phase: 'preRequest' | 'postResponse') {
  return result.scriptResults?.[phase]?.logs.map((l) => l.args) ?? []
}

describe('execute() — the post-response script reads the pre-request environment', () => {
  it('sees what the pre-request script set and not what it removed', async () => {
    const req: HttpRequest = {
      method: 'GET',
      url: await okEndpoint(),
      headers: {},
      variables: { x: 'old', z: 'gone', keep: 'same' },
      preRequestScript: [
        'fp.environment.set("x", "new")',
        'fp.environment.set("y", "fresh")',
        'fp.environment.remove("z")'
      ].join('\n'),
      postResponseScript: [
        'fp.log(fp.environment.get("x"), fp.environment.get("y"), String(fp.environment.get("z")))',
        'fp.log(JSON.stringify(fp.environment.toObject()))'
      ].join('\n')
    }
    const result = await execute(req, base)
    const [first, second] = logsOf(result, 'postResponse')
    expect(first).toEqual(['new', 'fresh', 'undefined'])
    expect(JSON.parse(second[0] as string)).toEqual({ x: 'new', y: 'fresh', keep: 'same' })
    expect(result.environmentChanges).toEqual({ set: { x: 'new', y: 'fresh' }, removed: ['z'] })
  })

  it('a post-response write built on a pre-request write keeps both steps', async () => {
    const result = await execute(
      {
        method: 'GET',
        url: await okEndpoint(),
        headers: {},
        variables: { counter: '1' },
        preRequestScript: 'fp.environment.set("counter", "5")',
        postResponseScript:
          'fp.environment.set("counter", String(Number(fp.environment.get("counter")) + 1))'
      },
      base
    )
    expect(result.environmentChanges?.set.counter).toBe('6')
  })

  it.each([
    ['no pre-request script', undefined],
    ['a blank pre-request script', '   \n  ']
  ])('with %s, post reads the environment as loaded', async (_label, preRequestScript) => {
    const result = await execute(
      {
        method: 'GET',
        url: await okEndpoint(),
        headers: {},
        variables: { x: 'old' },
        ...(preRequestScript !== undefined ? { preRequestScript } : {}),
        postResponseScript: 'fp.log(fp.environment.get("x"))'
      },
      base
    )
    expect(logsOf(result, 'postResponse')).toEqual([['old']])
  })

  it('a secret the pre-request script removed does not come back for post', async () => {
    const masker = createSecretMasker({
      nonce: mintExecutionNonce(),
      plaintextByName: { apiToken: 'LOADED-tok-31337' }
    })
    const result = await execute(
      {
        method: 'GET',
        url: await okEndpoint(),
        headers: {},
        variables: { ...masker.markerVariables },
        preRequestScript: 'fp.environment.remove("apiToken")',
        postResponseScript: [
          'fp.log(String(fp.environment.get("apiToken")))',
          'fp.log(String(Object.keys(fp.environment.toObject()).includes("apiToken")))'
        ].join('\n')
      },
      { ...base, secrets: masker }
    )
    expect(logsOf(result, 'postResponse')).toEqual([['undefined'], ['false']])
  })
})

describe('execute() — every value a secret held during the send is masked', () => {
  const LOADED = 'LOADED-tok-0a0a0a'
  const PRE = 'PRE-tok-1b1b1b'
  const POST = 'POST-tok-2c2c2c'
  const MID = 'MID-tok-3d3d3d'

  const ending = {
    'set to another value': `fp.environment.set("token", "${POST}")`,
    removed: 'fp.environment.remove("token")'
  }

  it.each(Object.entries(ending))(
    'post prints the value pre set, then the variable is %s',
    async (_label, postEnd) => {
      const result = await execute(
        {
          method: 'GET',
          url: await okEndpoint(),
          headers: {},
          preRequestScript: `fp.environment.set("token", "${PRE}")`,
          postResponseScript: [
            'const t = fp.environment.get("token")',
            'fp.log("token:", t)',
            'fp.test("got " + t, () => { fp.expect(t).to.equal("x") })',
            postEnd
          ].join('\n')
        },
        { ...base, secretNames: ['token'] }
      )
      const text = JSON.stringify(result.scriptResults)
      expect(text).not.toContain(PRE)
      expect(text).not.toContain(POST)
      expect(logsOf(result, 'postResponse')[0]).toEqual(['token:', '{secret:token}'])
    }
  )

  it.each(Object.entries(ending))(
    'pre prints the value it set, then post leaves the variable %s',
    async (_label, postEnd) => {
      const result = await execute(
        {
          method: 'GET',
          url: await okEndpoint(),
          headers: {},
          preRequestScript: `fp.environment.set("token", "${PRE}"); fp.log("${PRE}")`,
          postResponseScript: postEnd
        },
        { ...base, secretNames: ['token'] }
      )
      expect(JSON.stringify(result.scriptResults)).not.toContain(PRE)
      expect(logsOf(result, 'preRequest')).toEqual([['{secret:token}']])
    }
  )

  it('masks the loaded value a script printed before setting a new one', async () => {
    const masker = createSecretMasker({
      nonce: mintExecutionNonce(),
      plaintextByName: { token: LOADED }
    })
    const result = await execute(
      {
        method: 'GET',
        url: await okEndpoint(),
        headers: {},
        variables: { ...masker.markerVariables },
        preRequestScript: `fp.log(fp.environment.get("token")); fp.environment.set("token", "${PRE}")`
      },
      { ...base, secrets: masker }
    )
    expect(JSON.stringify(result.scriptResults)).not.toContain(LOADED)
    expect(logsOf(result, 'preRequest')).toEqual([['{secret:token}']])
  })

  it('masks the loaded value in the error of a pre-request script that replaced it (ISS-0215)', async () => {
    const masker = createSecretMasker({
      nonce: mintExecutionNonce(),
      plaintextByName: { token: LOADED }
    })
    const result = await execute(
      {
        method: 'GET',
        url: await okEndpoint(),
        headers: { Authorization: 'Bearer {{token}}' },
        variables: { ...masker.markerVariables },
        preRequestScript: [
          'const previous = fp.environment.get("token")',
          `fp.environment.set("token", "${PRE}")`,
          'throw new Error(previous)'
        ].join('\n')
      },
      { ...base, secrets: masker }
    )
    expect(result.notSent).toBe(true)
    expect(result.error).toBe('Pre-request script failed: {secret:token}')
    expect(JSON.stringify(result.scriptResults)).not.toContain(LOADED)
  })

  it.each([
    ['overwritten', `fp.environment.set("token", "${PRE}")`],
    ['removed', 'fp.environment.remove("token")']
  ])('masks a value set and %s within one script', async (_label, end) => {
    const result = await execute(
      {
        method: 'GET',
        url: await okEndpoint(),
        headers: {},
        preRequestScript: `fp.environment.set("token", "${MID}"); fp.log("${MID}"); ${end}`
      },
      { ...base, secretNames: ['token'] }
    )
    expect(JSON.stringify(result.scriptResults)).not.toContain(MID)
  })

  it('masks a response echo of the value pre sent after post replaced it', async () => {
    await server.forGet('/echo-replaced').thenCallback((req) => ({
      statusCode: 200,
      headers: { 'x-echo': String(req.headers['x-token']) },
      body: `you sent ${req.headers['x-token']}`
    }))
    const result = await execute(
      {
        method: 'GET',
        url: `${server.url}/echo-replaced`,
        headers: { 'X-Token': '{{token}}' },
        preRequestScript: `fp.environment.set("token", "${PRE}")`,
        postResponseScript: `fp.environment.set("token", "${POST}")`
      },
      { ...base, secretNames: ['token'] }
    )
    expect(result.response?.body).toBe('you sent {secret:token}')
    expect(result.response?.headers['x-echo']).toBe('{secret:token}')
  })

  it('masks a redirect-hop cookie URL carrying the value pre sent after post replaced it', async () => {
    await server.forGet(/\/hop\/.+/).thenCallback((req) => ({
      statusCode: 302,
      headers: { location: req.path.replace('/hop/', '/land/') }
    }))
    await server.forGet(/\/land\/.+/).thenReply(200, 'landed', { 'set-cookie': 'sid=1; Path=/' })
    const result = await execute(
      {
        method: 'GET',
        url: `${server.url}/hop/{{token}}`,
        headers: {},
        preRequestScript: `fp.environment.set("token", "${PRE}")`,
        postResponseScript: 'fp.environment.remove("token")'
      },
      { ...base, secretNames: ['token'] }
    )
    const urls = result.cookies?.received.map((c) => c.url) ?? []
    expect(urls).toHaveLength(1)
    expect(urls[0]).toContain('/land/{secret:token}')
    expect(JSON.stringify(result.cookies)).not.toContain(PRE)
  })
})
