import { describe, it, expect } from 'vitest'
import type { HistoryEntry } from '../../../shared/types'
import { historyRepeatRebuild, historyRepeatRequest, historyViewRequest } from './history-request'
import { buildHttpRequestPayload } from '../request/build-send-payload'

function entry(url: string, overrides: Partial<HistoryEntry['request']> = {}): HistoryEntry {
  return {
    id: 'run-1',
    timestamp: '2026-11-11T10:00:00.000Z',
    sourceFile: null,
    request: { method: 'GET', url, headers: { Accept: 'application/json' }, ...overrides },
    response: { status: 200, statusText: 'OK', headers: {}, body: '', timingMs: 1, sizeBytes: 0 }
  }
}

const shape = (r: {
  url: string
  params: { key: string; value: string; valueless?: boolean }[]
}) => ({
  url: r.url,
  params: r.params.map((p) => [p.key, p.value, p.valueless === true])
})

// The recorded URL carries the query; both history surfaces put it back in the
// Params grid, as the editor does for any request it opens.
describe.each([
  ['Open (read-only tab)', historyViewRequest],
  ['Repeat', historyRepeatRequest]
])('%s', (_label, build) => {
  it('splits the recorded URL into base and parameters', () => {
    expect(shape(build(entry('{{baseUrl}}/users?page=2&q=a%20b&token={{token}}&wsdl')))).toEqual({
      url: '{{baseUrl}}/users',
      params: [
        ['page', '2', false],
        ['q', 'a b', false],
        ['token', '{{token}}', false],
        ['wsdl', '', true]
      ]
    })
  })

  it('keeps a URL without a query as the base, with no parameters', () => {
    expect(shape(build(entry('{{baseUrl}}/users')))).toEqual({
      url: '{{baseUrl}}/users',
      params: []
    })
  })

  it('keeps the method and the recorded headers', () => {
    const r = build(entry('{{baseUrl}}/users?page=2', { method: 'DELETE' }))
    expect(r.method).toBe('DELETE')
    expect(r.headers.map((h) => [h.key, h.value])).toEqual([['Accept', 'application/json']])
  })
})

describe('Repeat — the send carries the recorded query', () => {
  it('hands the engine the base URL and the parameters, tokens verbatim', () => {
    const payload = buildHttpRequestPayload(
      historyRepeatRequest(entry('{{baseUrl}}/users?page=2&token={{token}}')),
      {}
    )
    expect(payload.url).toBe('{{baseUrl}}/users')
    expect(payload.params?.map((p) => [p.key, p.value])).toEqual([
      ['page', '2'],
      ['token', '{{token}}']
    ])
  })
})

describe('Open — read-only body hydration (moved unchanged)', () => {
  it('reads a form body into fields', () => {
    const r = historyViewRequest(
      entry('{{baseUrl}}/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'user=juan&pass=x%20y'
      })
    )
    expect(r.bodyType).toBe('x-www-form-urlencoded')
    expect(r.formFields.map((f) => [f.key, f.value])).toEqual([
      ['user', 'juan'],
      ['pass', 'x y']
    ])
  })

  it('opens a form body whose literal holds a bare `%` (raw text kept), reading `+` as a space', () => {
    const r = historyViewRequest(
      entry('{{baseUrl}}/order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'discount=10%&scope=read+write&id={{id}}'
      })
    )
    expect(r.bodyType).toBe('x-www-form-urlencoded')
    expect(r.formFields.map((f) => [f.key, f.value])).toEqual([
      ['discount', '10%'],
      ['scope', 'read write'],
      ['id', '{{id}}']
    ])
  })

  it('reads a JSON body as raw json', () => {
    const r = historyViewRequest(
      entry('{{baseUrl}}/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"a":1}'
      })
    )
    expect([r.bodyType, r.rawSubtype, r.body]).toEqual(['raw', 'json', '{"a":1}'])
  })
})

// ISS-0078: the run file stores no credential and no file bytes. A rebuilt
// Repeat request must not send what the writer put in their place.
describe('Repeat — what the run file cannot restore is left out', () => {
  const post = (headers: Record<string, string>, body?: string) =>
    entry('{{baseUrl}}/upload', { method: 'POST', headers, body })

  it.each([
    ['a scheme', 'Bearer <redacted>'],
    ['no scheme', '<redacted>'],
    ['a lowercase name and padding', '  Basic <redacted> ']
  ])('drops the redacted Authorization header (%s)', (_label, value) => {
    const name = value.startsWith(' ') ? 'authorization' : 'Authorization'
    const { request, omitted } = historyRepeatRebuild(post({ [name]: value, Accept: '*/*' }))
    expect(request.headers.map((h) => h.key)).toEqual(['Accept'])
    expect(request.auth).toEqual({ type: 'none' })
    expect(omitted).toEqual(['auth'])
  })

  it('keeps an Authorization value the writer did not redact (the text is not the placeholder)', () => {
    const { request, omitted } = historyRepeatRebuild(post({ Authorization: 'Bearer <redacted>x' }))
    expect(request.headers.map((h) => [h.key, h.value])).toEqual([
      ['Authorization', 'Bearer <redacted>x']
    ])
    expect(omitted).toEqual([])
  })

  it('drops the recorded Cookie header, whatever its case', () => {
    const { request, omitted } = historyRepeatRebuild(post({ cookie: 'sid=1', Accept: '*/*' }))
    expect(request.headers.map((h) => h.key)).toEqual(['Accept'])
    expect(omitted).toEqual(['cookie'])
  })

  it.each([
    ['a binary upload', 'image/png', '<bytes of abc__img.png — 1.2 MB>'],
    [
      'a binary raw body',
      'application/octet-stream',
      '[binary body, 2048 bytes, content-type: application/octet-stream]'
    ],
    [
      'a binary raw body with an encoding',
      'application/pdf',
      '[binary body, 10 bytes, content-type: application/pdf, content-encoding: gzip]'
    ],
    [
      'a multipart reconstruction',
      'multipart/form-data; boundary=----fp123',
      '------fp123\nContent-Disposition: form-data; name="a"\n\n1\n------fp123--'
    ]
  ])('sends no body and no Content-Type for %s', (_label, contentType, body) => {
    const { request, omitted } = historyRepeatRebuild(
      post({ 'Content-Type': contentType, 'X-Trace': 't' }, body)
    )
    expect(request.bodyType).toBe('none')
    expect(request.body).toBe('')
    expect(request.headers.map((h) => h.key)).toEqual(['X-Trace'])
    expect(omitted).toEqual(['body'])
  })

  it('keeps a text body that only mentions a placeholder, and its Content-Type', () => {
    const body = 'see <bytes of abc__img.png — 1.2 MB> below'
    const { request, omitted } = historyRepeatRebuild(post({ 'Content-Type': 'text/plain' }, body))
    expect([request.bodyType, request.body]).toEqual(['raw', body])
    expect(request.headers.map((h) => h.key)).toEqual(['Content-Type'])
    expect(omitted).toEqual([])
  })

  it('lists every omission once, in a fixed order, and the send carries none of them', () => {
    const { request, omitted } = historyRepeatRebuild(
      post(
        {
          Cookie: 'sid=1',
          'Content-Type': 'image/png',
          Authorization: 'Bearer <redacted>'
        },
        '<bytes of abc__img.png — 1.2 MB>'
      )
    )
    expect(omitted).toEqual(['auth', 'cookie', 'body'])
    const payload = buildHttpRequestPayload(request, {})
    expect(payload.headers).toEqual({})
    expect(payload.bodyType).toBe('none')
    expect(historyRepeatRequest(post({ Cookie: 'sid=1' }))).toEqual(
      historyRepeatRebuild(post({ Cookie: 'sid=1' })).request
    )
  })

  it('omits nothing from a plain JSON run', () => {
    const { request, omitted } = historyRepeatRebuild(
      post({ 'Content-Type': 'application/json' }, '{"a":1}')
    )
    expect([request.bodyType, request.body]).toEqual(['raw', '{"a":1}'])
    expect(omitted).toEqual([])
  })
})

// ISS-0034 — a header the run sent more than once comes back once per value.
describe('Open and Repeat — repeated headers survive the rebuild', () => {
  const repeated = entry('https://api.test/x', {
    headers: { Accept: 'text/html', Cookie: 'b=2' },
    headerList: [
      { name: 'Accept', value: 'application/json' },
      { name: 'Cookie', value: 'a=1' },
      { name: 'Accept', value: 'text/html' },
      { name: 'cookie', value: 'b=2' }
    ]
  })

  it('Open shows one row per recorded header, in order', () => {
    expect(historyViewRequest(repeated).headers.map((h) => [h.key, h.value])).toEqual([
      ['Accept', 'application/json'],
      ['Cookie', 'a=1'],
      ['Accept', 'text/html'],
      ['cookie', 'b=2']
    ])
  })

  it('Repeat sends both values and drops every Cookie', () => {
    const rebuilt = historyRepeatRebuild(repeated)
    const payload = buildHttpRequestPayload(rebuilt.request, {})
    expect(payload.headerList).toEqual([
      { name: 'Accept', value: 'application/json' },
      { name: 'Accept', value: 'text/html' }
    ])
    expect(rebuilt.omitted).toEqual(['cookie'])
  })
})
