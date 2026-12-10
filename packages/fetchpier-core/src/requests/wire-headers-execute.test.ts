import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { execute } from './execute'
import { parseHttpFile } from './parser'
import { DEFAULT_WORKSPACE_HTTP_SETTINGS } from '../workspace/defaults'
import type { HttpRequest } from '@shared/types'

// PIPE-013 (ISS-0023) — the record shows the headers that were sent. Runs the
// real transport against a local server: the headers dropped are decided there.

let server: http.Server
let origin: string
const seen: http.IncomingHttpHeaders[] = []
const seenRaw: string[][] = []

beforeAll(async () => {
  server = http.createServer((req, res) => {
    seen.push(req.headers)
    seenRaw.push(req.rawHeaders)
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const BODY = '{"id":1}'

function request(headerList: Array<{ name: string; value: string }>): HttpRequest {
  return {
    method: 'POST',
    url: `${origin}/items`,
    headers: Object.fromEntries(headerList.map((h) => [h.name, h.value])),
    headerList,
    body: BODY,
    bodyType: 'raw',
    variables: {}
  } as HttpRequest
}

describe('PIPE-013 — the record lists only the headers that were sent', () => {
  it('omits every dropped header from the snapshot and reports each one', async () => {
    const result = await execute(
      request([
        { name: 'Content-Type', value: 'application/json' },
        { name: 'Expect', value: '100-continue' },
        { name: 'transfer-encoding', value: 'chunked' },
        { name: 'Content-Length', value: '3' },
        { name: 'X-Trace', value: 'abc' }
      ]),
      { environmentId: null, workspaceSettings: DEFAULT_WORKSPACE_HTTP_SETTINGS }
    )

    expect(result.error).toBeUndefined()
    expect(result.response?.status).toBe(200)
    const names = Object.keys(result.request?.headers ?? {}).map((n) => n.toLowerCase())
    expect(names).toContain('x-trace')
    expect(names).toContain('content-type')
    expect(names).not.toContain('expect')
    expect(names).not.toContain('transfer-encoding')
    expect(names).not.toContain('content-length')
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        { code: 'HEADER_NOT_SENT', name: 'Expect', reason: 'EXPECT_UNSUPPORTED' },
        { code: 'HEADER_NOT_SENT', name: 'transfer-encoding', reason: 'TRANSPORT_MANAGED' },
        { code: 'HEADER_NOT_SENT', name: 'Content-Length', reason: 'LENGTH_MISMATCH' }
      ])
    )
    expect(seen.at(-1)?.expect).toBeUndefined()
  })

  it('keeps a Content-Length that matched the body in the snapshot', async () => {
    const result = await execute(request([{ name: 'Content-Length', value: '8' }]), {
      environmentId: null,
      workspaceSettings: DEFAULT_WORKSPACE_HTTP_SETTINGS
    })

    expect(result.response?.status).toBe(200)
    expect(result.request?.headers['Content-Length']).toBe('8')
    expect(result.warnings ?? []).not.toContainEqual(
      expect.objectContaining({ code: 'HEADER_NOT_SENT' })
    )
  })
})

// ISS-0034 — the snapshot's ordered list is the list that went on the wire:
// repeated names and their order kept, the headers the transport dropped left out.
describe('PIPE-015 (ISS-0034) — the snapshot keeps repeated headers as sent', () => {
  /** The server's received header lines, as `name: value`, minus what undici adds. */
  function received(): string[] {
    const raw = seenRaw.at(-1) ?? []
    const out: string[] = []
    for (let i = 0; i < raw.length; i += 2) out.push(`${raw[i]}: ${raw[i + 1]}`)
    return out.filter((l) => !/^(host|connection|content-length):/i.test(l))
  }

  it('lists every repeated header in the order the server received it', async () => {
    const result = await execute(
      request([
        { name: 'Accept', value: 'application/json' },
        { name: 'X-Trace', value: 'abc' },
        { name: 'Accept', value: 'text/html' }
      ]),
      { environmentId: null, workspaceSettings: DEFAULT_WORKSPACE_HTTP_SETTINGS }
    )

    expect(result.response?.status).toBe(200)
    const snapshot = result.request?.headerList?.map((h) => `${h.name}: ${h.value}`)
    expect(snapshot?.slice(0, 3)).toEqual([
      'Accept: application/json',
      'X-Trace: abc',
      'Accept: text/html'
    ])
    expect(snapshot).toEqual(received())
    // The record stays the lossy last-wins view.
    expect(result.request?.headers['Accept']).toBe('text/html')
  })

  it('leaves the dropped headers out of the list, every repeat of them', async () => {
    const result = await execute(
      request([
        { name: 'Expect', value: '100-continue' },
        { name: 'X-Trace', value: 'one' },
        { name: 'expect', value: '100-continue' },
        { name: 'X-Trace', value: 'two' }
      ]),
      { environmentId: null, workspaceSettings: DEFAULT_WORKSPACE_HTTP_SETTINGS }
    )

    expect(result.response?.status).toBe(200)
    const list = result.request?.headerList ?? []
    expect(list.some((h) => h.name.toLowerCase() === 'expect')).toBe(false)
    expect(list.filter((h) => h.name === 'X-Trace').map((h) => h.value)).toEqual(['one', 'two'])
    expect(list.map((h) => `${h.name}: ${h.value}`)).toEqual(received())
  })

  it('has no list when the request carried none (the record is the fallback)', async () => {
    const result = await execute(
      {
        method: 'GET',
        url: `${origin}/items`,
        headers: { Accept: 'text/html' },
        bodyType: 'none',
        variables: {}
      } as HttpRequest,
      { environmentId: null, workspaceSettings: DEFAULT_WORKSPACE_HTTP_SETTINGS }
    )

    expect(result.response?.status).toBe(200)
    expect(result.request?.headerList).toBeUndefined()
    expect(result.request?.headers['Accept']).toBe('text/html')
  })
})

// ISS-0061 — the engine the CLI uses: a file whose body section is only blank
// lines sends no body (no Content-Length, no chunked Transfer-Encoding).
describe('ISS-0061 — a body made only of blank lines sends nothing', () => {
  it.each(['GET', 'POST'])('%s with three blank lines after it sends no body', async (method) => {
    const parsed = parseHttpFile(`${method} ${origin}/items\n\n\n\n`).requests[0]
    const result = await execute({ ...parsed, variables: {} } as HttpRequest, {
      environmentId: null,
      workspaceSettings: DEFAULT_WORKSPACE_HTTP_SETTINGS
    })

    expect(result.response?.status).toBe(200)
    const sent = seen.at(-1)!
    // A body-less POST carries `Content-Length: 0` (RFC 9110 §8.6); either way, no bytes.
    expect(sent['content-length'] ?? '0').toBe('0')
    expect(sent['transfer-encoding']).toBeUndefined()
    expect(sent['content-type']).toBeUndefined()
  })
})
