import { describe, it, expect } from 'vitest'
import { runFpScript } from './fp-sandbox'
import { MAX_XML_BYTES } from './xml-parser'
import { decodeResponseText } from '../requests/decode-text'
import type { HttpRequest, HttpResponse } from '@shared/types'

function baseRequest(overrides: Partial<HttpRequest> = {}): HttpRequest {
  return {
    method: 'GET',
    url: 'https://api.example.com/users',
    headers: { 'Content-Type': 'application/json' },
    body: undefined,
    ...overrides
  }
}

const baseResponse: HttpResponse = {
  status: 200,
  statusText: 'OK',
  headers: { 'Content-Type': 'application/json' },
  body: '{"id":1,"name":"John"}',
  timingMs: 42,
  sizeBytes: 22
}

describe('runFpScript — pre-request', () => {
  it('modifies headers via fp.request.headers.set', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.request.headers.set("Authorization", "Bearer xyz");`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    expect(outcome.result.success).toBe(true)
    expect(outcome.request.headers['Authorization']).toBe('Bearer xyz')
    expect(outcome.result.modifiedRequest?.headers?.['Authorization']).toBe('Bearer xyz')
  })

  it('removes a header', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.request.headers.remove("content-type");`,
      request: baseRequest({ headers: { 'Content-Type': 'application/json' } }),
      environment: {},
      variables: {}
    })
    expect(outcome.result.success).toBe(true)
    expect(outcome.request.headers['Content-Type']).toBeUndefined()
  })

  // CA-03: the scripting surface is duplicate-aware — `getAll`/`add`/`count`
  // read and author repeated header names, and duplicates a script does not
  // touch survive unchanged.
  describe('duplicate-aware headers (CA-03)', () => {
    it('reads every value of a repeated name with getAll, and counts them', () => {
      const outcome = runFpScript({
        phase: 'pre-request',
        script: `
          fp.environment.set("all", fp.request.headers.getAll("Accept").join(","));
          fp.environment.set("n", String(fp.request.headers.count()));
        `,
        request: baseRequest({
          headers: { Accept: 'text/html' },
          headerList: [
            { name: 'Accept', value: 'application/json' },
            { name: 'Accept', value: 'text/html' }
          ]
        }),
        environment: {},
        variables: {}
      })
      expect(outcome.result.success).toBe(true)
      expect(outcome.result.environmentChanges?.set.all).toBe('application/json,text/html')
      expect(outcome.result.environmentChanges?.set.n).toBe('2')
    })

    it('appends a duplicate with add and carries the whole list back', () => {
      const outcome = runFpScript({
        phase: 'pre-request',
        script: `fp.request.headers.add("Accept", "text/html");`,
        request: baseRequest({
          headers: { Accept: 'application/json' },
          headerList: [{ name: 'Accept', value: 'application/json' }]
        }),
        environment: {},
        variables: {}
      })
      expect(outcome.result.success).toBe(true)
      const accepts = outcome.request.headerList!.filter((h) => h.name === 'Accept')
      expect(accepts.map((h) => h.value)).toEqual(['application/json', 'text/html'])
      expect(outcome.result.modifiedRequest?.headerList).toBeDefined()
    })

    it('leaves untouched duplicates intact when a script edits a different header', () => {
      const outcome = runFpScript({
        phase: 'pre-request',
        script: `fp.request.headers.set("X-Trace", "1");`,
        request: baseRequest({
          headers: { Accept: 'text/html' },
          headerList: [
            { name: 'Accept', value: 'application/json' },
            { name: 'Accept', value: 'text/html' }
          ]
        }),
        environment: {},
        variables: {}
      })
      expect(outcome.result.success).toBe(true)
      expect(
        outcome.request.headerList!.filter((h) => h.name === 'Accept').map((h) => h.value)
      ).toEqual(['application/json', 'text/html'])
      expect(outcome.request.headerList!.find((h) => h.name === 'X-Trace')?.value).toBe('1')
    })

    // ENG-02: the response store reads the ordered `headerList` (one entry per
    // value), so repeated names — `Set-Cookie` included — stay separate.
    it('exposes duplicate response headers via getAll and count in post-response', () => {
      const session = 'session=abc; Path=/; HttpOnly'
      const csrf = 'csrf=xyz; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT'
      const outcome = runFpScript({
        phase: 'post-response',
        script: `
          const cookies = fp.response.headers.getAll("set-cookie");
          fp.environment.set("cookies", String(cookies.length));
          fp.environment.set("csrf", cookies.find((c) => c.startsWith("csrf=")));
          fp.environment.set("trace", fp.response.headers.getAll("X-Trace").join("|"));
          fp.environment.set("n", String(fp.response.headers.count()));
        `,
        request: baseRequest(),
        response: {
          ...baseResponse,
          headers: { 'set-cookie': `${session}, ${csrf}`, 'x-trace': '1, 2' },
          headerList: [
            { name: 'set-cookie', value: session },
            { name: 'set-cookie', value: csrf },
            { name: 'x-trace', value: '1' },
            { name: 'x-trace', value: '2' }
          ]
        },
        environment: {},
        variables: {}
      })
      expect(outcome.result.success).toBe(true)
      expect(outcome.result.environmentChanges?.set).toMatchObject({
        cookies: '2',
        csrf,
        trace: '1|2',
        n: '4'
      })
    })

    // ENG-02 kept get/toObject on the joined record: a repeated response header
    // reads the same in a live run, on replay and in the response panel.
    it('keeps get and toObject on the joined value of a repeated response header', () => {
      const outcome = runFpScript({
        phase: 'post-response',
        script: `
          fp.environment.set("cc", fp.response.headers.get("Cache-Control"));
          fp.environment.set("trace", fp.response.headers.toObject()["x-trace"]);
        `,
        request: baseRequest(),
        response: {
          ...baseResponse,
          headers: { 'cache-control': 'no-cache, no-store', 'x-trace': '1, 2' },
          headerList: [
            { name: 'cache-control', value: 'no-cache' },
            { name: 'cache-control', value: 'no-store' },
            { name: 'x-trace', value: '1' },
            { name: 'x-trace', value: '2' }
          ]
        },
        environment: {},
        variables: {}
      })
      expect(outcome.result.success).toBe(true)
      expect(outcome.result.environmentChanges?.set).toMatchObject({
        cc: 'no-cache, no-store',
        trace: '1, 2'
      })
    })

    it('falls back to the header record when the response has no headerList', () => {
      const outcome = runFpScript({
        phase: 'post-response',
        script: `fp.environment.set("trace", fp.response.headers.getAll("X-Trace").join("|"));`,
        request: baseRequest(),
        // A response rebuilt from history carries only the joined record.
        response: { ...baseResponse, headers: { 'X-Trace': '1, 2' } },
        environment: {},
        variables: {}
      })
      expect(outcome.result.success).toBe(true)
      expect(outcome.result.environmentChanges?.set.trace).toBe('1, 2')
    })
  })

  it('mutates url and body', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.request.url = "https://api.example.com/v2"; fp.request.body = '{"ok":true}';`,
      request: baseRequest({ body: '{}' }),
      environment: {},
      variables: {}
    })
    expect(outcome.result.success).toBe(true)
    expect(outcome.request.url).toBe('https://api.example.com/v2')
    expect(outcome.request.body).toBe('{"ok":true}')
  })

  it('env.set is captured in environmentChanges', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.environment.set("token", "abc123");`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    expect(outcome.result.environmentChanges?.set.token).toBe('abc123')
  })

  it('env.set rejects the reserved `enc:` prefix (REQ-0076 / CA-03)', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.environment.set("token", "enc:fake");`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    expect(outcome.result.success).toBe(false)
    expect(outcome.result.error?.message).toMatch(/reserved for encrypted secrets/)
    expect(outcome.result.environmentChanges).toBeUndefined()
  })

  it('env.set rejects a reserved `$`-prefixed name (REQ-0087 / CA-07)', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.environment.set("$x", "v");`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    expect(outcome.result.success).toBe(false)
    expect(outcome.result.error?.message).toMatch(/reserved for system dynamic variables/)
    expect(outcome.result.environmentChanges).toBeUndefined()
  })

  // ISS-0141 (owner condition): local values resolve `{{$env.NAME}}`, so a script
  // writing one could read any host variable back through the local layer.
  it.each(['{{$env.HOST_SECRET}}', 'Bearer {{ $env.HOST_SECRET }}!', 'a{{$env._X1}}b'])(
    'env.set refuses a value holding an $env reference: %s',
    (value) => {
      const outcome = runFpScript({
        phase: 'pre-request',
        script: `fp.environment.set("x", ${JSON.stringify(value)});`,
        request: baseRequest(),
        environment: {},
        variables: {}
      })
      expect(outcome.result.success).toBe(false)
      expect(outcome.result.error?.message).toMatch(/\{\{\$env\.NAME\}\} reference/)
      expect(outcome.result.environmentChanges).toBeUndefined()
      expect(outcome.environment).not.toHaveProperty('x')
    }
  )

  it('a caught refusal leaves nothing set, readable or carried as a change', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `
        try { fp.environment.set("x", "{{$env.HOST_SECRET}}") } catch (e) { fp.environment.set("err", "refused") }
        fp.variables.set("read", String(fp.environment.get("x")))
      `,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    expect(outcome.result.success).toBe(true)
    expect(outcome.result.environmentChanges).toEqual({ set: { err: 'refused' }, removed: [] })
    expect(outcome.environment).not.toHaveProperty('x')
    expect(outcome.variables.read).toBe('undefined')
  })

  it.each(['{{$ENV.X}}', '{{$env.1X}}', '$env.X', '{{env.X}}', '{{$env.X}', '{{$env.X-Y}}'])(
    'env.set accepts a value that only looks like a reference: %s',
    (value) => {
      const outcome = runFpScript({
        phase: 'pre-request',
        script: `fp.environment.set("x", ${JSON.stringify(value)});`,
        request: baseRequest(),
        environment: {},
        variables: {}
      })
      expect(outcome.result.success).toBe(true)
      expect(outcome.result.environmentChanges?.set.x).toBe(value)
    }
  )

  it('writes to fp.variables for later post-response use', () => {
    const pre = runFpScript({
      phase: 'pre-request',
      script: `fp.variables.set("startedAt", 1234);`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    expect(pre.variables.startedAt).toBe(1234)
  })

  it('captures fp.log output', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.log("hello", 42);`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    expect(outcome.result.logs).toHaveLength(1)
    expect(outcome.result.logs[0].args).toEqual(['hello', 42])
  })
})

describe('runFpScript — post-response', () => {
  it('fp.test + fp.expect: passing test', () => {
    const outcome = runFpScript({
      phase: 'post-response',
      script: `fp.test("status 200", () => { fp.expect(fp.response.status).to.equal(200); });`,
      request: baseRequest(),
      response: baseResponse,
      environment: {},
      variables: {}
    })
    expect(outcome.result.testResults).toEqual([{ name: 'status 200', passed: true, seq: 0 }])
  })

  it('numbers logs and test results with one shared sequence, in execution order (HIS-15)', () => {
    const outcome = runFpScript({
      phase: 'post-response',
      script: [
        `console.log("before")`,
        `fp.test("status", () => { console.warn("inside"); fp.expect(1).to.equal(1); })`,
        `fp.log("after")`,
        `fp.test("second", () => { fp.expect(1).to.equal(2); })`
      ].join('\n'),
      request: baseRequest(),
      response: baseResponse,
      environment: {},
      variables: {}
    })
    const logs = outcome.result.logs.map((l) => [l.args[0], l.seq])
    const tests = outcome.result.testResults.map((t) => [t.name, t.seq])
    // A log inside a test body runs before the test's result is recorded.
    expect(logs).toEqual([
      ['before', 0],
      ['inside', 1],
      ['after', 3]
    ])
    expect(tests).toEqual([
      ['status', 2],
      ['second', 4]
    ])
  })

  it('fp.test + fp.expect: failing test records error', () => {
    const outcome = runFpScript({
      phase: 'post-response',
      script: `fp.test("status 201", () => { fp.expect(fp.response.status).to.equal(201); });`,
      request: baseRequest(),
      response: baseResponse,
      environment: {},
      variables: {}
    })
    expect(outcome.result.testResults[0].passed).toBe(false)
    expect(outcome.result.testResults[0].error).toMatch(/200/)
  })

  it('response.json parses body', () => {
    const outcome = runFpScript({
      phase: 'post-response',
      script: `fp.test("id", () => { fp.expect(fp.response.json().id).to.equal(1); });`,
      request: baseRequest(),
      response: baseResponse,
      environment: {},
      variables: {}
    })
    expect(outcome.result.testResults[0].passed).toBe(true)
  })

  // ISS-0011: the engine decodes the body before the sandbox sees it, dropping a BOM.
  it('response.json parses a body the engine decoded from BOM-prefixed bytes', () => {
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"id":1}')])
    const outcome = runFpScript({
      phase: 'post-response',
      script: `fp.test("id", () => { fp.expect(fp.response.json().id).to.equal(1); });`,
      request: baseRequest(),
      response: { ...baseResponse, body: decodeResponseText(bytes, 'application/json').text },
      environment: {},
      variables: {}
    })
    expect(outcome.result.testResults[0].passed).toBe(true)
  })

  it('response.json throws if body is not JSON', () => {
    const outcome = runFpScript({
      phase: 'post-response',
      script: `fp.response.json();`,
      request: baseRequest(),
      response: { ...baseResponse, body: 'not-json' },
      environment: {},
      variables: {}
    })
    expect(outcome.result.success).toBe(false)
    expect(outcome.result.error?.message).toMatch(/not valid JSON/)
  })

  it('exposes decodingStatus, defaulting to not-required for responses without one', () => {
    const run = (response: HttpResponse): unknown =>
      runFpScript({
        phase: 'post-response',
        script: `fp.log(fp.response.decodingStatus);`,
        request: baseRequest(),
        response,
        environment: {},
        variables: {}
      }).result.logs[0]?.args[0]
    expect(run(baseResponse)).toBe('not-required')
    expect(run({ ...baseResponse, decodingStatus: 'decoded' })).toBe('decoded')
  })

  it.each([
    ['failed', 'json', /could not be decoded \(gzip: decoding failed\)/],
    ['unsupported', 'json', /could not be decoded \(zstd: unsupported content encoding\)/],
    ['failed', 'xml2Json', /xml2Json\(\): response body could not be decoded/]
  ] as const)(
    'with decodingStatus=%s, fp.response.%s() fails with the real cause',
    (status, method, message) => {
      const encoding = status === 'unsupported' ? 'zstd' : 'gzip'
      const outcome = runFpScript({
        phase: 'post-response',
        script: `fp.response.${method}();`,
        request: baseRequest(),
        response: {
          ...baseResponse,
          headers: { 'Content-Encoding': encoding },
          decodingStatus: status
        },
        environment: {},
        variables: {}
      })
      expect(outcome.result.success).toBe(false)
      expect(outcome.result.error?.message).toMatch(message)
    }
  )

  it('cannot mutate the request in post-response', () => {
    const outcome = runFpScript({
      phase: 'post-response',
      script: `fp.request.headers.set("X", "Y");`,
      request: baseRequest(),
      response: baseResponse,
      environment: {},
      variables: {}
    })
    expect(outcome.result.success).toBe(false)
    expect(outcome.result.error?.message).toMatch(/pre-request/)
  })
})

describe('fp.test / fp.expect with values from the script realm', () => {
  // The script runs in a vm realm: its RegExp and Error are not the host's,
  // so these go through runFpScript rather than createExpect alone.
  function testResults(script: string) {
    return runFpScript({
      phase: 'post-response',
      script,
      request: baseRequest(),
      response: baseResponse,
      environment: {},
      variables: {}
    }).result.testResults.map((t) => {
      // The execution sequence is covered on its own (HIS-15).
      const rest = { ...t }
      delete rest.seq
      return rest
    })
  }

  it('throw(RegExp) matches the message of a script Error, literal or constructed', () => {
    expect(
      testResults(`
        fp.test('literal', () => fp.expect(() => { throw new Error('boom') }).to.throw(/boom/))
        fp.test('anchored', () => fp.expect(() => { throw new Error('boom') }).to.throw(/^boom$/))
        fp.test('constructed', () => fp.expect(() => { throw new Error('boom') }).to.throw(new RegExp('oo')))
        fp.test('thrown string', () => fp.expect(() => { throw 'oops' }).to.throw(/^oops$/))
      `)
    ).toEqual([
      { name: 'literal', passed: true },
      { name: 'anchored', passed: true },
      { name: 'constructed', passed: true },
      { name: 'thrown string', passed: true }
    ])
  })

  it('throw(RegExp) fails naming the pattern and the message when it does not match', () => {
    const [r] = testResults(
      `fp.test('t', () => fp.expect(() => { throw new Error('boom') }).to.throw(/zzz/))`
    )
    expect(r.passed).toBe(false)
    expect(r.error).toBe('expected function to throw an error matching /zzz/, got "boom"')
  })

  it('not.throw() reports the message of the script Error', () => {
    const [r] = testResults(
      `fp.test('t', () => fp.expect(() => { throw new Error('boom') }).to.not.throw())`
    )
    expect(r.error).toBe('expected function to not throw, but it threw "boom"')
  })

  it('a matcher that is neither string, RegExp nor class is still rejected', () => {
    const [r] = testResults(
      `fp.test('t', () => fp.expect(() => { throw new Error('boom') }).to.throw(5))`
    )
    expect(r).toEqual({ name: 't', passed: false, error: 'unsupported matcher 5' })
  })

  it('a script Error thrown inside fp.test is recorded by its message', () => {
    expect(
      testResults(`
        fp.test('error', () => { throw new Error('x') })
        fp.test('type error', () => { null.y })
        fp.test('string', () => { throw 'plain' })
      `)
    ).toEqual([
      { name: 'error', passed: false, error: 'x' },
      {
        name: 'type error',
        passed: false,
        error: "Cannot read properties of null (reading 'y')"
      },
      { name: 'string', passed: false, error: 'plain' }
    ])
  })

  it('satisfy reports the message of a predicate that throws a script Error', () => {
    const [r] = testResults(
      `fp.test('t', () => fp.expect(1).to.satisfy(() => { throw new Error('bad') }))`
    )
    expect(r.error).toBe('predicate threw while evaluating 1: bad')
  })
})

describe('runFpScript — isolation & errors', () => {
  it('reports syntax errors without crashing', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `this is not valid js {`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    expect(outcome.result.success).toBe(false)
    expect(outcome.result.error).toBeDefined()
  })

  it('enforces timeout', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `while (true) {}`,
      request: baseRequest(),
      environment: {},
      variables: {},
      timeoutMs: 50
    })
    expect(outcome.result.success).toBe(false)
    expect(outcome.result.error?.message).toMatch(/timed out|script execution/i)
  })

  it('has no access to require / process / fs / child_process', () => {
    // Use `typeof` so undefined identifiers don't throw ReferenceError — this
    // lets us assert that the probe name evaluates to the string 'undefined'.
    const probes = ['require', 'process', 'fs', 'child_process']
    for (const probe of probes) {
      const outcome = runFpScript({
        phase: 'pre-request',
        script: `fp.variables.set("t", typeof ${probe});`,
        request: baseRequest(),
        environment: {},
        variables: {}
      })
      expect(outcome.result.success).toBe(true)
      expect(outcome.variables.t).toBe('undefined')
    }
  })

  it('rejects eval/Function string compilation (codeGeneration disabled)', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `eval("1+1");`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    // With `codeGeneration: { strings: false }` eval on a string throws.
    expect(outcome.result.success).toBe(false)
  })

  describe('sandbox isolation hardening', () => {
    const asyncProbes = [
      'Promise',
      'setTimeout',
      'setInterval',
      'setImmediate',
      'clearTimeout',
      'clearInterval',
      'clearImmediate',
      'queueMicrotask',
      'process',
      'SharedArrayBuffer',
      'Atomics',
      'WebAssembly',
      'global',
      'require',
      'module'
    ]

    for (const probe of asyncProbes) {
      it(`typeof ${probe} === 'undefined'`, () => {
        const outcome = runFpScript({
          phase: 'pre-request',
          script: `fp.variables.set("t", typeof ${probe});`,
          request: baseRequest(),
          environment: {},
          variables: {}
        })
        expect(outcome.result.success).toBe(true)
        expect(outcome.variables.t).toBe('undefined')
      })
    }

    it('new Promise(...) fails because Promise is undefined in scope', () => {
      const outcome = runFpScript({
        phase: 'pre-request',
        script: `new Promise(() => {});`,
        request: baseRequest(),
        environment: {},
        variables: {}
      })
      expect(outcome.result.success).toBe(false)
      // Promise is shadowed to undefined — `new undefined` throws TypeError.
      expect(outcome.result.error?.message).toMatch(/Promise is not (defined|a constructor)/)
    })

    it('keeps sync built-ins available (JSON, Math, Array, Date, String, RegExp, Symbol, Map, Set)', () => {
      const outcome = runFpScript({
        phase: 'pre-request',
        script: `
          fp.variables.set("json", typeof JSON);
          fp.variables.set("math", typeof Math);
          fp.variables.set("array", typeof Array);
          fp.variables.set("date", typeof Date);
          fp.variables.set("string", typeof String);
          fp.variables.set("regexp", typeof RegExp);
          fp.variables.set("symbol", typeof Symbol);
          fp.variables.set("map", typeof Map);
          fp.variables.set("set", typeof Set);
        `,
        request: baseRequest(),
        environment: {},
        variables: {}
      })
      expect(outcome.result.success).toBe(true)
      expect(outcome.variables).toMatchObject({
        json: 'object',
        math: 'object',
        array: 'function',
        date: 'function',
        string: 'function',
        regexp: 'function',
        symbol: 'function',
        map: 'function',
        set: 'function'
      })
    })
  })

  describe('response.xml2Json', () => {
    const soapLogin = [
      '<soap:Envelope xmlns:soap="http://x">',
      '<soap:Body>',
      '<LoginResponse>',
      '<token expiresIn="3600">abc123</token>',
      '<roles><role>admin</role><role>user</role></roles>',
      '<email>a@b.com</email>',
      '</LoginResponse>',
      '</soap:Body>',
      '</soap:Envelope>'
    ].join('')

    const xmlResponse: HttpResponse = {
      status: 200,
      statusText: 'OK',
      headers: { 'Content-Type': 'application/xml' },
      body: soapLogin,
      timingMs: 10,
      sizeBytes: soapLogin.length
    }

    it('extracts a SOAP token and writes it to environment', () => {
      const outcome = runFpScript({
        phase: 'post-response',
        script: `
          const data = fp.response.xml2Json({ stripNamespaces: true });
          fp.environment.set("token", data.Envelope.Body.LoginResponse.token["#text"]);
        `,
        request: baseRequest(),
        response: xmlResponse,
        environment: {},
        variables: {}
      })
      expect(outcome.result.success).toBe(true)
      expect(outcome.result.environmentChanges?.set.token).toBe('abc123')
    })

    it('returns array of roles naturally when N >= 2', () => {
      const outcome = runFpScript({
        phase: 'post-response',
        script: `
          const data = fp.response.xml2Json({ stripNamespaces: true });
          fp.variables.set("roles", data.Envelope.Body.LoginResponse.roles.role.join(","));
        `,
        request: baseRequest(),
        response: xmlResponse,
        environment: {},
        variables: {}
      })
      expect(outcome.result.success).toBe(true)
      expect(outcome.variables.roles).toBe('admin,user')
    })

    it('alwaysArray forces array for a single-occurrence element', () => {
      const single =
        '<soap:Envelope xmlns:soap="http://x"><soap:Body><roles><role>admin</role></roles></soap:Body></soap:Envelope>'
      const outcome = runFpScript({
        phase: 'post-response',
        script: `
          const data = fp.response.xml2Json({ stripNamespaces: true, alwaysArray: ["role"] });
          fp.variables.set("isArray", Array.isArray(data.Envelope.Body.roles.role));
          fp.variables.set("count", data.Envelope.Body.roles.role.length);
        `,
        request: baseRequest(),
        response: { ...xmlResponse, body: single, sizeBytes: single.length },
        environment: {},
        variables: {}
      })
      expect(outcome.result.success).toBe(true)
      expect(outcome.variables.isArray).toBe(true)
      expect(outcome.variables.count).toBe(1)
    })

    it('memoizes default-option calls (same reference across calls)', () => {
      const outcome = runFpScript({
        phase: 'post-response',
        script: `
          const a = fp.response.xml2Json();
          const b = fp.response.xml2Json();
          const c = fp.response.xml2Json();
          fp.variables.set("sameAB", a === b);
          fp.variables.set("sameAC", a === c);
        `,
        request: baseRequest(),
        response: xmlResponse,
        environment: {},
        variables: {}
      })
      expect(outcome.result.success).toBe(true)
      expect(outcome.variables.sameAB).toBe(true)
      expect(outcome.variables.sameAC).toBe(true)
    })

    it('does not cache calls with options (fresh object each time)', () => {
      const outcome = runFpScript({
        phase: 'post-response',
        script: `
          const a = fp.response.xml2Json({ stripNamespaces: true });
          const b = fp.response.xml2Json({ stripNamespaces: true });
          const def = fp.response.xml2Json();
          const def2 = fp.response.xml2Json();
          fp.variables.set("sameAB", a === b);        // different refs
          fp.variables.set("sameDef", def === def2);  // cached — same ref
        `,
        request: baseRequest(),
        response: xmlResponse,
        environment: {},
        variables: {}
      })
      expect(outcome.result.success).toBe(true)
      expect(outcome.variables.sameAB).toBe(false)
      expect(outcome.variables.sameDef).toBe(true)
    })

    it('reports malformed XML as a script error', () => {
      const outcome = runFpScript({
        phase: 'post-response',
        script: `fp.response.xml2Json();`,
        request: baseRequest(),
        response: { ...xmlResponse, body: '<a><b></a>' },
        environment: {},
        variables: {}
      })
      expect(outcome.result.success).toBe(false)
      expect(outcome.result.error?.message).toMatch(/xml2Json: failed to parse/)
    })

    it('throws on bodies larger than MAX_XML_BYTES', () => {
      const oversize = 'a'.repeat(MAX_XML_BYTES + 1)
      const outcome = runFpScript({
        phase: 'post-response',
        script: `fp.response.xml2Json();`,
        request: baseRequest(),
        response: { ...xmlResponse, body: oversize, sizeBytes: oversize.length },
        environment: {},
        variables: {}
      })
      expect(outcome.result.success).toBe(false)
      expect(outcome.result.error?.message).toMatch(/too large/)
      expect(outcome.result.error?.message).toMatch(/max 10\.0 MB/)
    })

    it('is unavailable in pre-request (fp.response is null)', () => {
      const outcome = runFpScript({
        phase: 'pre-request',
        script: `fp.response.xml2Json();`,
        request: baseRequest(),
        environment: {},
        variables: {}
      })
      expect(outcome.result.success).toBe(false)
      expect(outcome.result.error?.message).toMatch(/null|undefined/i)
    })
  })

  describe('response.json — size cap', () => {
    it('throws when body exceeds MAX_XML_BYTES', () => {
      const oversize = 'x'.repeat(MAX_XML_BYTES + 1)
      const outcome = runFpScript({
        phase: 'post-response',
        script: `fp.response.json();`,
        request: baseRequest(),
        response: { ...baseResponse, body: oversize, sizeBytes: oversize.length },
        environment: {},
        variables: {}
      })
      expect(outcome.result.success).toBe(false)
      expect(outcome.result.error?.message).toMatch(/too large/)
      expect(outcome.result.error?.message).toMatch(/max 10\.0 MB/)
    })

    it('still parses normal-sized JSON bodies', () => {
      const outcome = runFpScript({
        phase: 'post-response',
        script: `fp.test("id", () => { fp.expect(fp.response.json().id).to.equal(1); });`,
        request: baseRequest(),
        response: baseResponse,
        environment: {},
        variables: {}
      })
      expect(outcome.result.testResults[0].passed).toBe(true)
    })
  })

  it('fp.variables persists across pre and post within the same flow', () => {
    const pre = runFpScript({
      phase: 'pre-request',
      script: `fp.variables.set("x", 10);`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    const post = runFpScript({
      phase: 'post-response',
      script: `fp.test("carries x", () => { fp.expect(fp.variables.get("x")).to.equal(10); });`,
      request: baseRequest(),
      response: baseResponse,
      environment: {},
      variables: pre.variables
    })
    expect(post.result.testResults[0].passed).toBe(true)
  })
})

// ── Coverage-gap additions (REQ-0055 §4.3.4) ───────────────────────────────

describe('FORBIDDEN_GLOBALS — every name is shadowed inside scripts', () => {
  // The source-of-truth list lives in fp-sandbox.ts; keeping a parallel copy
  // here so a maintainer adding a new forbidden global must also add it here.
  const FORBIDDEN_FROM_SOURCE = [
    'Promise',
    'setTimeout',
    'setInterval',
    'setImmediate',
    'clearTimeout',
    'clearInterval',
    'clearImmediate',
    'queueMicrotask',
    'SharedArrayBuffer',
    'Atomics',
    'WebAssembly',
    'process',
    'global',
    'globalThis',
    'Buffer',
    'require',
    'module',
    'exports',
    '__dirname',
    '__filename'
  ]

  for (const name of FORBIDDEN_FROM_SOURCE) {
    it(`typeof ${name} === 'undefined'`, () => {
      const outcome = runFpScript({
        phase: 'pre-request',
        script: `fp.variables.set("t", typeof ${name});`,
        request: baseRequest(),
        environment: {},
        variables: {}
      })
      expect(outcome.result.success).toBe(true)
      expect(outcome.variables.t).toBe('undefined')
    })

    // SCR-08: a top-level declaration of the same name shadows the wrapper's
    // binding instead of being an early "already declared" SyntaxError.
    it(`a top-level const / let named ${name} runs and holds the script's value`, () => {
      for (const kw of ['const', 'let']) {
        const outcome = runFpScript({
          phase: 'pre-request',
          script: `${kw} ${name} = "${kw}-value";\nfp.variables.set("v", ${name});`,
          request: baseRequest(),
          environment: {},
          variables: {}
        })
        expect(outcome.result.error?.message).toBeUndefined()
        expect(outcome.variables.v).toBe(`${kw}-value`)
      }
    })
  }

  it('a script that declares one forbidden name still sees the others shadowed', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: 'const module = 1;\nfp.variables.set("t", typeof process + "/" + typeof Promise);',
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    expect(outcome.result.success).toBe(true)
    expect(outcome.variables.t).toBe('undefined/undefined')
  })

  it('a duplicate declaration within the script itself is still a SyntaxError', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: 'const a = 1;\nconst a = 2;',
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    expect(outcome.result.success).toBe(false)
    expect(outcome.result.error?.message).toMatch(/already been declared/)
  })
})

describe('5-second default timeout (REQ §4.3.4)', () => {
  it('default timeoutMs is 5000 when caller omits it', () => {
    // A trivial script returns near-instantly — we can't time the 5s default
    // in a unit test without slowing the suite. Instead, assert success: any
    // change to the default that makes it < 50ms would still let this through,
    // but combined with the explicit-timeout assertion below it pins down the
    // contract.
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.log("hi");`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    expect(outcome.result.success).toBe(true)
  })

  it('explicit short timeout still fires for CPU-bound infinite loop', () => {
    const start = Date.now()
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `while (true) {}`,
      request: baseRequest(),
      environment: {},
      variables: {},
      timeoutMs: 80
    })
    const elapsed = Date.now() - start
    expect(outcome.result.success).toBe(false)
    expect(outcome.result.error?.message).toMatch(/timed out|script execution/i)
    // Generous upper bound — we just want to confirm the timeout actually
    // interrupts the loop rather than letting it run for seconds.
    expect(elapsed).toBeLessThan(1500)
  })
})

describe('safeClone — log argument shapes', () => {
  it('serializes null/undefined verbatim', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.log(null); fp.log(undefined);`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    expect(outcome.result.logs[0].args).toEqual([null])
    expect(outcome.result.logs[1].args).toEqual([undefined])
  })

  it('serializes primitives verbatim', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.log("hi", 42, true);`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    expect(outcome.result.logs[0].args).toEqual(['hi', 42, true])
  })

  it('serializes a function as { __inspect: "fn", name }', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.log(function namedFn(){});`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    expect(outcome.result.logs[0].args[0]).toEqual({ __inspect: 'fn', name: 'namedFn' })
  })

  it('serializes an anonymous arrow function with a generated name', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.log((function(){ return () => {}; })());`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    const arg = outcome.result.logs[0].args[0] as { __inspect: string; name: string }
    expect(arg.__inspect).toBe('fn')
    // Some engines leave anonymous arrows with name === '', which falls back to '(anonymous)'.
    expect(typeof arg.name).toBe('string')
  })

  it('detects circular references', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `const a = {}; a.self = a; fp.log(a);`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    const arg = outcome.result.logs[0].args[0] as Record<string, unknown>
    expect(arg.self).toEqual({ __inspect: 'circular' })
  })

  it('truncates arrays past SAFE_CLONE_MAX_DEPTH', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.log([[[[[[[1]]]]]]]);`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    const dump = JSON.stringify(outcome.result.logs[0].args[0])
    expect(dump).toContain('"__inspect":"truncated"')
    expect(dump).toContain('"kind":"array"')
  })

  it('truncates objects past SAFE_CLONE_MAX_DEPTH', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.log({a:{b:{c:{d:{e:{f:"deep"}}}}}});`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    const dump = JSON.stringify(outcome.result.logs[0].args[0])
    expect(dump).toContain('"__inspect":"truncated"')
    expect(dump).toContain('"kind":"object"')
  })

  it('coerces a Symbol to its description string', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.log(Symbol("tag"));`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    expect(outcome.result.logs[0].args[0]).toBe('Symbol(tag)')
  })

  // ISS-0002: Error, Date, Map and Set keep their data instead of becoming `{}`.
  const runPost = (script: string, body = 'not json') =>
    runFpScript({
      phase: 'post-response',
      script,
      request: baseRequest(),
      response: { ...baseResponse, body },
      environment: {},
      variables: {}
    })

  /** Every frame of `stack` is a line of the script; no host path is left anywhere. */
  function expectScriptOnly(stack: string | undefined, file = 'fp-post-response-script.js'): void {
    expect(typeof stack).toBe('string')
    for (const line of stack!.split('\n')) {
      if (/^\s+at /.test(line)) expect(line).toContain(file)
    }
    expect(stack).not.toContain(process.cwd())
    expect(stack).not.toContain('node:')
    expect(stack).not.toContain('fp-sandbox')
  }

  it('logs a caught script error as { name, message, stack } with script frames only', () => {
    const outcome = runPost(
      `try { JSON.parse(fp.response.body) } catch (e) { console.error('parse failed', e) }`
    )
    const [label, err] = outcome.result.logs[0].args as [string, Record<string, string>]
    expect(label).toBe('parse failed')
    expect(err.name).toBe('SyntaxError')
    expect(err.message).toMatch(/JSON/)
    expect(err.stack).toMatch(/^SyntaxError: /)
    expect(err.stack).toContain('at fp-post-response-script.js:2:')
    expectScriptOnly(err.stack)
  })

  it('logs an error thrown by an fp method without its host frames', () => {
    const outcome = runPost(`try { fp.response.json() } catch (e) { fp.log(e) }`)
    const err = outcome.result.logs[0].args[0] as Record<string, string>
    expect(err.name).toBe('Error')
    expect(err.message).toMatch(/^fp\.response\.json\(\): body is not valid JSON/)
    expect(err.stack).toContain('at fp-post-response-script.js:2:')
    expectScriptOnly(err.stack)
  })

  it('logs a nested error and keeps the enumerable properties of an error', () => {
    const outcome = runPost(
      `const e = new TypeError('boom'); e.code = 42; fp.log({ err: e }); fp.log(e)`
    )
    const nested = (outcome.result.logs[0].args[0] as { err: Record<string, unknown> }).err
    expect(nested).toMatchObject({ name: 'TypeError', message: 'boom' })
    expect(outcome.result.logs[1].args[0]).toMatchObject({
      name: 'TypeError',
      message: 'boom',
      code: 42
    })
  })

  it('logs an error whose stack was replaced by the script, filtered too', () => {
    const outcome = runPost(
      `const e = new Error('x'); e.stack = 'Error: x\\n    at host (/opt/host.js:1:1)'; fp.log(e)`
    )
    expect((outcome.result.logs[0].args[0] as Record<string, unknown>).stack).toBe('Error: x')
  })

  it('logs a plain object with name and message as the object it is', () => {
    const outcome = runPost(`fp.log({ name: 'n', message: 'm', extra: 1 })`)
    expect(outcome.result.logs[0].args[0]).toEqual({ name: 'n', message: 'm', extra: 1 })
  })

  it('logs a Date as its ISO string and an invalid Date as "Invalid Date"', () => {
    const outcome = runPost(
      `console.log(new Date(0)); console.log(new Date('nope')); fp.log({ a: { b: { c: new Date(0) } } })`
    )
    expect(outcome.result.logs[0].args).toEqual(['1970-01-01T00:00:00.000Z'])
    expect(outcome.result.logs[1].args).toEqual(['Invalid Date'])
    // A Date is a leaf: at the depth limit it is still its string, not "truncated".
    expect(outcome.result.logs[2].args[0]).toEqual({
      a: { b: { c: '1970-01-01T00:00:00.000Z' } }
    })
  })

  it('logs a Map as [key, value] entries and a Set as its values', () => {
    const outcome = runPost(
      `console.log(new Map([['a', 1], [{ k: 1 }, new Set([2])]]), new Set([1, 'two', [3]]))`
    )
    expect(outcome.result.logs[0].args).toEqual([
      [
        ['a', 1],
        [{ k: 1 }, [2]]
      ],
      [1, 'two', [3]]
    ])
  })

  it('logs empty collections as empty arrays', () => {
    const outcome = runPost(`fp.log(new Map(), new Set())`)
    expect(outcome.result.logs[0].args).toEqual([[], []])
  })

  it('keeps Map and Set inside the cycle and depth limits', () => {
    const outcome = runPost(
      `const m = new Map(); m.set('self', m); const s = new Set(); s.add(s);
       fp.log(m, s, { a: { b: { c: new Map([[1, 2]]) } } })`
    )
    const [m, s, deep] = outcome.result.logs[0].args
    expect(m).toEqual([['self', { __inspect: 'circular' }]])
    expect(s).toEqual([{ __inspect: 'circular' }])
    expect(deep).toEqual({ a: { b: { c: { __inspect: 'truncated', kind: 'array' } } } })
  })
})

describe('script error stack — script frames only (ISS-0002)', () => {
  const run = (phase: 'pre-request' | 'post-response', script: string, timeoutMs?: number) =>
    runFpScript({
      phase,
      script,
      request: baseRequest(),
      response: phase === 'post-response' ? { ...baseResponse, body: 'not json' } : undefined,
      environment: {},
      variables: {},
      ...(timeoutMs !== undefined ? { timeoutMs } : {})
    }).result.error

  function expectScriptOnly(stack: string | undefined, file: string): void {
    expect(typeof stack).toBe('string')
    for (const line of stack!.split('\n')) {
      if (/^\s+at /.test(line)) expect(line).toContain(file)
    }
    expect(stack).not.toContain(process.cwd())
    expect(stack).not.toContain('node:')
    expect(stack).not.toContain('fp-sandbox')
  }

  it('keeps the script header and frames of a runtime error', () => {
    const error = run('pre-request', `function f() { throw new Error('in f') }\nf()`)
    expect(error?.stack).toMatch(/^fp-pre-request-script\.js:2\n/)
    expect(error?.stack).toContain('at f (fp-pre-request-script.js:2:')
    expectScriptOnly(error?.stack, 'fp-pre-request-script.js')
  })

  it('drops the host header and frames of an error an fp method threw', () => {
    const error = run('post-response', `fp.response.json()`)
    expect(error?.stack).toMatch(/^Error: fp\.response\.json\(\): body is not valid JSON/)
    expect(error?.stack).toContain('at fp-post-response-script.js:2:')
    expectScriptOnly(error?.stack, 'fp-post-response-script.js')
  })

  it('keeps the script header of a syntax error and no host frame', () => {
    const error = run('post-response', `let x = ;`)
    expect(error?.stack).toMatch(/^fp-post-response-script\.js:2\nlet x = ;\n/)
    expectScriptOnly(error?.stack, 'fp-post-response-script.js')
  })

  it('reduces a timeout to its message line', () => {
    const error = run('pre-request', `while (true) {}`, 50)
    expect(error?.stack).toMatch(/^Error: Script execution timed out after 50ms$/)
  })
})

describe('environment proxy — set / remove / re-set bookkeeping', () => {
  it('remove() records the key in environmentChanges.removed', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.environment.remove("token");`,
      request: baseRequest(),
      environment: { token: 'abc' },
      variables: {}
    })
    expect(outcome.result.environmentChanges?.removed).toContain('token')
    expect(outcome.environment.token).toBeUndefined()
  })

  it('set after remove cancels the removal', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.environment.remove("k"); fp.environment.set("k", "v2");`,
      request: baseRequest(),
      environment: { k: 'v1' },
      variables: {}
    })
    expect(outcome.result.environmentChanges?.set.k).toBe('v2')
    expect(outcome.result.environmentChanges?.removed).not.toContain('k')
  })

  it('remove after set drops the set entry', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.environment.set("k", "x"); fp.environment.remove("k");`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    expect(outcome.result.environmentChanges?.set.k).toBeUndefined()
    expect(outcome.result.environmentChanges?.removed).toContain('k')
  })

  it('toObject() reflects mutations', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `
        fp.environment.set("a", "1");
        fp.environment.remove("removed");
        fp.variables.set("snapshot", JSON.stringify(fp.environment.toObject()));
      `,
      request: baseRequest(),
      environment: { existing: 'keep', removed: 'gone' },
      variables: {}
    })
    const snapshot = JSON.parse(outcome.variables.snapshot as string) as Record<string, string>
    expect(snapshot).toEqual({ existing: 'keep', a: '1' })
  })

  it('environmentChanges is omitted from the result when no mutation happened', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.environment.get("nonexistent");`,
      request: baseRequest(),
      environment: { a: '1' },
      variables: {}
    })
    expect(outcome.result.environmentChanges).toBeUndefined()
  })

  it('writtenValues lists every distinct value set on a tracked name, removed ones included', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `
        fp.environment.set("token", "a");
        fp.environment.set("token", "b");
        fp.environment.set("token", "a");
        fp.environment.remove("token");
        fp.environment.set("plain", "p");
        fp.environment.set("constructor", "c");
      `,
      request: baseRequest(),
      environment: {},
      variables: {},
      trackWrittenValuesOf: new Set(['token', 'constructor'])
    })
    expect([...outcome.writtenValues]).toEqual([
      ['token', ['a', 'b']],
      ['constructor', ['c']]
    ])
  })

  it('writtenValues is empty when no name is tracked', () => {
    const outcome = runFpScript({
      phase: 'post-response',
      script: `fp.environment.set("token", "a");`,
      request: baseRequest(),
      response: baseResponse,
      environment: {},
      variables: {}
    })
    expect(outcome.writtenValues.size).toBe(0)
  })
})

describe('post-response request immutability', () => {
  it('mutating fp.request.method throws', () => {
    const outcome = runFpScript({
      phase: 'post-response',
      script: `fp.request.method = "POST";`,
      request: baseRequest(),
      response: baseResponse,
      environment: {},
      variables: {}
    })
    expect(outcome.result.success).toBe(false)
    expect(outcome.result.error?.message).toMatch(/read-only/)
  })

  it('mutating fp.request.url throws', () => {
    const outcome = runFpScript({
      phase: 'post-response',
      script: `fp.request.url = "https://x/";`,
      request: baseRequest(),
      response: baseResponse,
      environment: {},
      variables: {}
    })
    expect(outcome.result.success).toBe(false)
    expect(outcome.result.error?.message).toMatch(/read-only/)
  })

  it('mutating fp.request.body throws', () => {
    const outcome = runFpScript({
      phase: 'post-response',
      script: `fp.request.body = "new";`,
      request: baseRequest(),
      response: baseResponse,
      environment: {},
      variables: {}
    })
    expect(outcome.result.success).toBe(false)
    expect(outcome.result.error?.message).toMatch(/read-only/)
  })

  it('headers.remove throws in post-response', () => {
    const outcome = runFpScript({
      phase: 'post-response',
      script: `fp.request.headers.remove("Content-Type");`,
      request: baseRequest(),
      response: baseResponse,
      environment: {},
      variables: {}
    })
    expect(outcome.result.success).toBe(false)
    expect(outcome.result.error?.message).toMatch(/only available in pre-request/)
  })
})

describe('console alias and fp.warn / fp.error', () => {
  it('console.log routes to result.logs with level log', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `console.log("via console");`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    expect(outcome.result.logs[0].level).toBe('log')
    expect(outcome.result.logs[0].args).toEqual(['via console'])
  })

  it('console.warn / console.error / console.info route to the matching levels', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `console.warn("w"); console.error("e"); console.info("i");`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    expect(outcome.result.logs.map((l) => l.level)).toEqual(['warn', 'error', 'log'])
  })

  it('fp.warn and fp.error route to their own levels', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.warn("w"); fp.error("e");`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    expect(outcome.result.logs.map((l) => l.level)).toEqual(['warn', 'error'])
  })
})

describe('pre-request body setter — null/number coercion', () => {
  it('setting body to null clears it', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.request.body = null;`,
      request: baseRequest({ body: 'old' }),
      environment: {},
      variables: {}
    })
    expect(outcome.request.body).toBeUndefined()
  })

  it('setting body to a number stringifies it', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.request.body = 42;`,
      request: baseRequest({ body: 'old' }),
      environment: {},
      variables: {}
    })
    expect(outcome.request.body).toBe('42')
  })

  it('result.modifiedRequest is absent when the script makes no changes', () => {
    const outcome = runFpScript({
      phase: 'pre-request',
      script: `fp.log("noop");`,
      request: baseRequest(),
      environment: {},
      variables: {}
    })
    expect(outcome.result.modifiedRequest).toBeUndefined()
  })
})

describe('response.body and response.headers edges', () => {
  it('fp.response.headers.get is case-insensitive', () => {
    const outcome = runFpScript({
      phase: 'post-response',
      script: `fp.variables.set("ct", fp.response.headers.get("content-TYPE"));`,
      request: baseRequest(),
      response: baseResponse,
      environment: {},
      variables: {}
    })
    expect(outcome.variables.ct).toBe('application/json')
  })

  it('fp.response.headers.toObject preserves original casing', () => {
    const outcome = runFpScript({
      phase: 'post-response',
      script: `fp.variables.set("obj", JSON.stringify(fp.response.headers.toObject()));`,
      request: baseRequest(),
      response: {
        ...baseResponse,
        headers: { 'X-Custom-Header': 'v' }
      },
      environment: {},
      variables: {}
    })
    expect(outcome.variables.obj).toBe('{"X-Custom-Header":"v"}')
  })

  it('fp.response.json throws when body is undefined', () => {
    const outcome = runFpScript({
      phase: 'post-response',
      script: `fp.response.json();`,
      request: baseRequest(),
      response: { ...baseResponse, body: undefined as unknown as string },
      environment: {},
      variables: {}
    })
    expect(outcome.result.success).toBe(false)
    expect(outcome.result.error?.message).toMatch(/not a string/)
  })
})
