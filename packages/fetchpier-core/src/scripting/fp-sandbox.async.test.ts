// Isolation tests for async syntax in the synchronous sandbox (ISS-0121).
//
// `async` functions, `await`, async generators and `Array.fromAsync` create
// promises without the `Promise` identifier the wrapper shadows. These tests
// pin what the sandbox does with them: continuations run inside the run and
// under its timeout, a run that created a promise fails with one message, an
// `fp.test` callback that returns a thenable is a failed test, memory stays
// bounded however many promises a script creates, and no rejection of a
// script's promise ever reaches the host as an `unhandledRejection`.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runFpScript, SYNC_ONLY_MESSAGE, SYNC_TEST_MESSAGE } from './fp-sandbox'
import type { HttpRequest } from '@shared/types'

function baseRequest(): HttpRequest {
  return { method: 'GET', url: 'https://example.com/', headers: {}, body: undefined }
}

function run(script: string, timeoutMs?: number) {
  return runFpScript({
    phase: 'pre-request',
    script,
    request: baseRequest(),
    environment: {},
    variables: {},
    ...(timeoutMs !== undefined ? { timeoutMs } : {})
  })
}

/** Two macrotasks: Node processes pending rejections between them. */
const settle = (): Promise<void> =>
  new Promise((resolve) => setImmediate(() => setImmediate(resolve)))

let hostRejections: unknown[] = []
const onRejection = (reason: unknown): void => {
  hostRejections.push(reason)
}
beforeEach(() => {
  hostRejections = []
  process.on('unhandledRejection', onRejection)
})
afterEach(() => {
  process.off('unhandledRejection', onRejection)
})

describe('fp sandbox — async syntax (ISS-0121)', () => {
  it('a write after `await` lands inside the run, and the run fails as not synchronous', async () => {
    const outcome = run(
      "(async () => { await 0; fp.environment.set('token', 'abc'); fp.request.headers.set('X-A', '1') })()"
    )
    expect(outcome.result.success).toBe(false)
    expect(outcome.result.error?.message).toBe(SYNC_ONLY_MESSAGE)
    // The continuation ran before the result was built, not after it.
    expect(outcome.result.environmentChanges?.set).toEqual({ token: 'abc' })
    expect(outcome.result.modifiedRequest?.headers).toEqual({ 'X-A': '1' })
    const before = JSON.stringify(outcome)
    await settle()
    expect(JSON.stringify(outcome)).toBe(before)
    expect(hostRejections).toEqual([])
  })

  it('an async fp.test callback is a failed test, never a pass', async () => {
    const outcome = run("fp.test('status is 500', async () => { fp.expect(200).to.equal(500) })")
    expect(outcome.result.testResults).toHaveLength(1)
    expect(outcome.result.testResults[0]).toMatchObject({
      name: 'status is 500',
      passed: false,
      error: SYNC_TEST_MESSAGE
    })
    expect(outcome.result.success).toBe(false)
    await settle()
    expect(hostRejections).toEqual([])
  })

  it('an fp.test callback that returns a non-promise thenable is a failed test', () => {
    const outcome = run("fp.test('thenable', () => ({ then() {} }))")
    expect(outcome.result.testResults[0]).toMatchObject({ passed: false, error: SYNC_TEST_MESSAGE })
    // No promise was created, so the run itself still succeeds.
    expect(outcome.result.success).toBe(true)
  })

  it('a synchronous fp.test callback still passes', () => {
    const outcome = run("fp.test('ok', () => { fp.expect(1).to.equal(1) })")
    expect(outcome.result.testResults[0]).toMatchObject({ passed: true })
    expect(outcome.result.success).toBe(true)
  })

  it('a loop after `await` is stopped by the timeout and does not block the host afterwards', async () => {
    const started = Date.now()
    const outcome = run('(async () => { await 0; while (true) {} })()', 100)
    expect(outcome.result.success).toBe(false)
    expect(outcome.result.error?.message).toMatch(/timed out after 100ms/)
    const returned = Date.now()
    expect(returned - started).toBeGreaterThanOrEqual(90)
    await new Promise((resolve) => setImmediate(resolve))
    expect(Date.now() - returned).toBeLessThan(500)
  })

  it('an error thrown after `await` does not reach the host', async () => {
    const outcome = run('(async () => { await 0; null.x })()')
    expect(outcome.result.success).toBe(false)
    expect(outcome.result.error?.message).toBe(SYNC_ONLY_MESSAGE)
    await settle()
    expect(hostRejections).toEqual([])
  })

  it('Array.fromAsync and async generators fail the run the same way', async () => {
    for (const script of [
      'Array.fromAsync([1])',
      'const g = async function* () { yield 1 }; g().next()'
    ]) {
      const outcome = run(script)
      expect(outcome.result.error?.message, script).toBe(SYNC_ONLY_MESSAGE)
    }
    await settle()
    expect(hostRejections).toEqual([])
  })

  it('a synchronous script is unaffected', () => {
    const outcome = run("fp.environment.set('a', '1'); fp.variables.set('t', typeof Promise)")
    expect(outcome.result.success).toBe(true)
    expect(outcome.result.environmentChanges?.set).toEqual({ a: '1' })
    expect(outcome.variables['t']).toBe('undefined')
  })

  it('a loop creating promises ends with the timeout error and bounded memory', async () => {
    const heapBefore = process.memoryUsage().heapUsed
    const outcome = run('const f = async () => {}; while (true) { f() }', 300)
    expect(outcome.result.success).toBe(false)
    expect(outcome.result.error?.message).toMatch(/timed out after 300ms/)
    expect(process.memoryUsage().heapUsed - heapBefore).toBeLessThan(64 * 1024 * 1024)
    await settle()
    expect(hostRejections).toEqual([])
  })

  it('a loop creating rejected promises ends with the timeout error and no host rejection', async () => {
    const heapBefore = process.memoryUsage().heapUsed
    const outcome = run("const f = async () => { throw new Error('x') }; while (true) { f() }", 300)
    expect(outcome.result.success).toBe(false)
    expect(outcome.result.error?.message).toMatch(/timed out after 300ms/)
    expect(process.memoryUsage().heapUsed - heapBefore).toBeLessThan(64 * 1024 * 1024)
    await settle()
    expect(hostRejections).toEqual([])
  })

  it('a `constructor` getter on the script promise prototype never runs after the run', async () => {
    const outcome = run(`
      const p = (async () => { await 0; throw new Error('late') })()
      Object.defineProperty(Object.getPrototypeOf(p), 'constructor', {
        configurable: true,
        get() { fp.log('getter ran'); throw new Error('getter') }
      })
    `)
    expect(outcome.result.error?.message).toBe(SYNC_ONLY_MESSAGE)
    const logsAfterRun = outcome.result.logs.length
    await settle()
    expect(outcome.result.logs.length).toBe(logsAfterRun)
    expect(hostRejections).toEqual([])
  })

  it('a frozen script promise that rejects does not reach the host', async () => {
    run("const p = (async () => { await 0; throw new Error('frozen') })(); Object.freeze(p)")
    await settle()
    expect(hostRejections).toEqual([])
  })

  it('the core never installs a process listener', () => {
    const source = readFileSync(fileURLToPath(new URL('./fp-sandbox.ts', import.meta.url)), 'utf8')
    expect(source).not.toMatch(/process\.(on|once|addListener|prependListener)\(/)
  })
})
