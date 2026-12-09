/**
 * ISS-0020 — an invalid value in the `http` block of `.fetchpier/settings.json`
 * falls back to its default and is reported once per run as
 * `HTTP_SETTING_INVALID`, naming the field and never the value. Before, a
 * non-integer `maxRedirects` failed every send with an opaque transport error.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getLocal, type Mockttp } from 'mockttp'
import { executeRun } from '../../src/commands/request/run'
import type { RunSummary } from '../../src/types'

let server: Mockttp
const workspaces: string[] = []

beforeAll(async () => {
  server = getLocal()
  await server.start()
}, 60_000)
afterAll(async () => {
  await server.stop()
})
afterEach(async () => {
  await server.reset()
  for (const ws of workspaces.splice(0)) rmSync(ws, { recursive: true, force: true })
})

function buildWorkspace(files: Record<string, string>, http: unknown): string {
  const ws = mkdtempSync(join(tmpdir(), 'fp-http-settings-'))
  workspaces.push(ws)
  mkdirSync(join(ws, '.fetchpier'), { recursive: true })
  writeFileSync(join(ws, '.fetchpier', 'settings.json'), JSON.stringify({ version: 1, http }))
  const envDir = join(ws, 'environments', 'dev')
  mkdirSync(envDir, { recursive: true })
  writeFileSync(
    join(envDir, 'config.json'),
    JSON.stringify({ id: 'dev', name: 'dev', variables: {} })
  )
  mkdirSync(join(ws, 'requests'), { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(ws, 'requests', name), content)
  }
  return ws
}

interface JsonWarning {
  message: string
  detail?: { code: string; field?: string }
}

async function runJson(ws: string): Promise<{ summary: RunSummary; warnings: JsonWarning[] }> {
  const json = join(ws, 'out.json')
  const summary = await executeRun(
    { workspace: ws, environment: 'dev', paths: [], reporters: [{ type: 'json', output: json }] },
    {
      cwd: ws,
      env: {} as NodeJS.ProcessEnv,
      reporterContext: { write: () => undefined, writeErr: () => undefined }
    }
  )
  const report = JSON.parse(readFileSync(json, 'utf-8')) as { warnings?: JsonWarning[] }
  return { summary, warnings: report.warnings ?? [] }
}

describe('ISS-0020 — invalid workspace HTTP settings on the command line', () => {
  it('a numeric-string maxRedirects runs with the default, follows redirects, and is reported once', async () => {
    await server.forGet('/start').thenReply(302, '', { location: server.urlFor('/end') })
    await server.forGet('/end').thenReply(200, 'ok')
    await server.forGet('/plain').thenReply(200, 'ok')
    const ws = buildWorkspace(
      {
        'a.http': `GET ${server.urlFor('/start')}\n`,
        'b.http': `GET ${server.urlFor('/plain')}\n`
      },
      { followRedirects: true, maxRedirects: '5' }
    )
    const { summary, warnings } = await runJson(ws)

    expect(summary.summary.requests).toEqual({ total: 2, passed: 2, failed: 0 })
    expect(summary.units.map((u) => u.response?.status)).toEqual([200, 200])
    const advisories = warnings.filter((w) => w.detail?.code === 'HTTP_SETTING_INVALID')
    expect(advisories.map((w) => w.detail)).toEqual([
      { code: 'HTTP_SETTING_INVALID', field: 'maxRedirects' }
    ])
    expect(advisories[0]?.message).toContain('.fetchpier/settings.json')
    expect(advisories[0]?.message).toContain('http.maxRedirects')
    // Names the field, never quotes the value.
    expect(advisories[0]?.message).not.toMatch(/"5"|\b5\b/)
  })

  it('an http block that is not an object runs with every default and names http', async () => {
    await server.forGet('/plain').thenReply(200, 'ok')
    const ws = buildWorkspace({ 'b.http': `GET ${server.urlFor('/plain')}\n` }, [
      'not',
      'an',
      'object'
    ])
    const { summary, warnings } = await runJson(ws)
    expect(summary.summary.requests.failed).toBe(0)
    expect(
      warnings.filter((w) => w.detail?.code === 'HTTP_SETTING_INVALID').map((w) => w.detail)
    ).toEqual([{ code: 'HTTP_SETTING_INVALID', field: 'http' }])
  })

  it('a valid http block produces no advisory', async () => {
    await server.forGet('/plain').thenReply(200, 'ok')
    const ws = buildWorkspace({ 'b.http': `GET ${server.urlFor('/plain')}\n` }, { maxRedirects: 3 })
    const { warnings } = await runJson(ws)
    expect(warnings.filter((w) => w.detail?.code === 'HTTP_SETTING_INVALID')).toEqual([])
  })
})
