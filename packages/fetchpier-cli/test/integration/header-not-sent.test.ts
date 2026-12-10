/**
 * ISS-0023 — PIPE-014: the CLI sends a request carrying hand-written transport
 * headers, says which ones it left off, and carries the code in the JSON report.
 * The headers used to make every send fail before a byte left.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getLocal, type Mockttp } from 'mockttp'
import { executeRun } from '../../src/commands/request/run'

let server: Mockttp

beforeAll(async () => {
  server = getLocal()
  await server.start()
})
afterAll(async () => {
  await server.stop()
})

const workspaces: string[] = []
afterEach(async () => {
  await server.reset()
  for (const ws of workspaces.splice(0)) rmSync(ws, { recursive: true, force: true })
})

function buildWorkspace(url: string): string {
  const ws = mkdtempSync(join(tmpdir(), 'fp-header-not-sent-'))
  workspaces.push(ws)
  mkdirSync(join(ws, '.fetchpier'), { recursive: true })
  writeFileSync(join(ws, '.fetchpier', 'settings.json'), JSON.stringify({ version: 1 }))
  const envDir = join(ws, 'environments', 'dev')
  mkdirSync(envDir, { recursive: true })
  writeFileSync(
    join(envDir, 'config.json'),
    JSON.stringify({ id: 'dev', name: 'dev', variables: {} })
  )
  mkdirSync(join(ws, 'requests'), { recursive: true })
  writeFileSync(
    join(ws, 'requests', 'upload.http'),
    [
      `POST ${url}/upload`,
      'Content-Type: application/json',
      'Expect: 100-continue',
      'Content-Length: 3',
      '',
      '{"id":1}',
      ''
    ].join('\n')
  )
  return ws
}

describe('PIPE-014 — the CLI names the hand-written headers it did not send', () => {
  it('sends the request, warns per header, and reports the code in JSON', async () => {
    const endpoint = await server.forPost('/upload').thenReply(200, 'ok')
    const ws = buildWorkspace(server.url)
    const reportPath = join(ws, 'report.json')
    const stderr: string[] = []

    const run = await executeRun(
      {
        workspace: ws,
        environment: 'dev',
        paths: ['requests/upload.http'],
        reporters: [{ type: 'json', output: reportPath }]
      },
      {
        cwd: ws,
        env: {} as NodeJS.ProcessEnv,
        reporterContext: { write: () => {}, writeErr: (s: string) => stderr.push(s) }
      }
    )

    expect(run.summary.requests.failed).toBe(0)
    expect(run.summary.requests.passed).toBe(1)
    const [seen] = await endpoint.getSeenRequests()
    expect(seen!.headers['expect']).toBeUndefined()
    expect(seen!.headers['content-length']).toBe('8')

    const report = JSON.parse(readFileSync(reportPath, 'utf-8')) as {
      warnings?: { message: string; detail?: { code: string; name?: string; reason?: string } }[]
    }
    expect(report.warnings?.map((w) => w.detail)).toEqual(
      expect.arrayContaining([
        { code: 'HEADER_NOT_SENT', name: 'Expect', reason: 'EXPECT_UNSUPPORTED' },
        { code: 'HEADER_NOT_SENT', name: 'Content-Length', reason: 'LENGTH_MISMATCH' }
      ])
    )
    const expectMessage = report.warnings?.find((w) => w.detail?.name === 'Expect')?.message
    expect(expectMessage).toContain('Expect')
    expect(expectMessage).toContain('not sent')
  })
})
