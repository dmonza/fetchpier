import { describe, expect, it } from 'vitest'
import { normalizeWireHeaderList, normalizeWireHeaderRecord } from './wire-headers'

// ISS-0023: the headers undici refuses (or that make it fail the send) are left
// off the wire, each named once; everything else passes through untouched.

describe('normalizeWireHeaderList', () => {
  it.each([
    ['Transfer-Encoding', 'chunked', 'TRANSPORT_MANAGED'],
    ['Keep-Alive', 'timeout=5', 'TRANSPORT_MANAGED'],
    ['Upgrade', 'websocket', 'TRANSPORT_MANAGED'],
    ['Expect', '100-continue', 'EXPECT_UNSUPPORTED']
  ] as const)('drops %s and names it (%s)', (name, value, reason) => {
    const out = normalizeWireHeaderList(
      [
        { name: 'Accept', value: '*/*' },
        { name, value },
        { name: 'X-Trace', value: '1' }
      ],
      8
    )
    expect(out.headers).toEqual([
      { name: 'Accept', value: '*/*' },
      { name: 'X-Trace', value: '1' }
    ])
    expect(out.dropped).toEqual([{ name, reason }])
  })

  it('matches names regardless of case and reports each name once, as first written', () => {
    const out = normalizeWireHeaderList(
      [
        { name: 'transfer-encoding', value: 'chunked' },
        { name: 'TRANSFER-ENCODING', value: 'gzip' },
        { name: 'eXpEcT', value: 'anything' }
      ],
      0
    )
    expect(out.headers).toEqual([])
    expect(out.dropped).toEqual([
      { name: 'transfer-encoding', reason: 'TRANSPORT_MANAGED' },
      { name: 'eXpEcT', reason: 'EXPECT_UNSUPPORTED' }
    ])
  })

  it('keeps a Content-Length equal to the body length, without an advisory', () => {
    const list = [{ name: 'Content-Length', value: '8' }]
    expect(normalizeWireHeaderList(list, 8)).toEqual({ headers: list, dropped: [] })
  })

  it('keeps Content-Length: 0 for an empty body', () => {
    const list = [{ name: 'content-length', value: '0' }]
    expect(normalizeWireHeaderList(list, 0)).toEqual({ headers: list, dropped: [] })
  })

  it.each([
    ['a stale value', [{ name: 'Content-Length', value: '3' }]],
    ['one byte off', [{ name: 'Content-Length', value: '9' }]],
    ['a non-numeric value', [{ name: 'Content-Length', value: 'eight' }]],
    ['a padded value', [{ name: 'Content-Length', value: ' 8' }]],
    [
      'a repeated header, even when each value matches',
      [
        { name: 'Content-Length', value: '8' },
        { name: 'content-length', value: '8' }
      ]
    ]
  ])('drops every Content-Length for %s', (_label, list) => {
    const out = normalizeWireHeaderList([{ name: 'Accept', value: '*/*' }, ...list], 8)
    expect(out.headers).toEqual([{ name: 'Accept', value: '*/*' }])
    expect(out.dropped).toEqual([{ name: list[0]!.name, reason: 'LENGTH_MISMATCH' }])
  })

  it('leaves Connection and every other header alone', () => {
    const list = [
      { name: 'Connection', value: 'keep-alive' },
      { name: 'Host', value: 'example.test' },
      { name: 'Content-Type', value: 'application/json' }
    ]
    expect(normalizeWireHeaderList(list, 2)).toEqual({ headers: list, dropped: [] })
  })

  it('does not mutate its input', () => {
    const list = [{ name: 'Upgrade', value: 'h2c' }]
    normalizeWireHeaderList(list, 0)
    expect(list).toEqual([{ name: 'Upgrade', value: 'h2c' }])
  })
})

describe('normalizeWireHeaderRecord', () => {
  it('applies the same rule to the record shape', () => {
    const out = normalizeWireHeaderRecord(
      { Accept: '*/*', 'Keep-Alive': 'timeout=5', 'Content-Length': '3' },
      8
    )
    expect(out.headers).toEqual({ Accept: '*/*' })
    expect(out.dropped).toEqual([
      { name: 'Keep-Alive', reason: 'TRANSPORT_MANAGED' },
      { name: 'Content-Length', reason: 'LENGTH_MISMATCH' }
    ])
  })

  it('returns the same record when nothing is dropped', () => {
    const record = { Accept: '*/*', 'Content-Length': '8' }
    const out = normalizeWireHeaderRecord(record, 8)
    expect(out.headers).toBe(record)
    expect(out.dropped).toEqual([])
  })
})
