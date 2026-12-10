import { describe, it, expect } from 'vitest'
import type { HttpRequest, ParsedHttpFile } from '../../shared/types'
import { isUnreadableFile, loadedTabFields } from './loaded-tab'

const request = (overrides: Partial<HttpRequest> = {}): HttpRequest => ({
  method: 'GET',
  url: 'https://x/users?page=2',
  headers: {},
  ...overrides
})

const file = (overrides: Partial<ParsedHttpFile> = {}): ParsedHttpFile => ({
  requests: [request()],
  variablesUsed: [],
  ...overrides
})

describe('loadedTabFields', () => {
  it('maps the first request into the editor state, with the tab fields a load sets', () => {
    const fields = loadedTabFields(
      file({ requestId: 'file-id', tail: '\n###\nGET https://y/\n' }),
      'tab-id'
    )
    expect(fields?.request.url).toBe('https://x/users')
    expect(fields?.request.params.map((p) => [p.key, p.value])).toEqual([['page', '2']])
    expect(fields?.requestId).toBe('file-id')
    expect(fields?.tail).toBe('\n###\nGET https://y/\n')
  })

  // ISS-0060: a single request closed by a bare `###` has a tail but no other
  // request, so the "more than one request" notice must not show.
  it('marks the tab multi-request only when the file holds more than one request', () => {
    const two = loadedTabFields(
      file({ requests: [request(), request()], tail: '###\nGET https://y/\n' }),
      'tab-id'
    )
    expect(two?.multiRequest).toBe(true)
    const closed = loadedTabFields(file({ tail: '###\n' }), 'tab-id')
    expect(closed?.tail).toBe('###\n')
    expect(closed?.multiRequest).toBe(false)
    expect(loadedTabFields(file(), 'tab-id')?.multiRequest).toBe(false)
  })

  it("keeps the tab's own id when the file has none", () => {
    expect(loadedTabFields(file(), 'tab-id')?.requestId).toBe('tab-id')
  })

  it('records whether the id came from the file (ISS-0081)', () => {
    expect(loadedTabFields(file({ requestId: 'file-id' }), 'tab-id')?.requestIdSource).toBe('file')
    expect(loadedTabFields(file(), 'tab-id')?.requestIdSource).toBe('generated')
  })

  it("carries the first request's load warnings and normalization mark", () => {
    const fields = loadedTabFields(
      file({
        requests: [
          request({ loadWarnings: ['unknown # @settings key "x"'], normalizedOnLoad: true }),
          request({ loadWarnings: ['from the second request'] })
        ],
        warnings: ['unknown # @settings key "x"', 'from the second request']
      }),
      'tab-id'
    )
    expect(fields?.loadWarnings).toEqual(['unknown # @settings key "x"'])
    expect(fields?.normalizedOnLoad).toBe(true)
  })

  it('carries neither for a clean file', () => {
    const fields = loadedTabFields(file(), 'tab-id')
    expect(fields?.loadWarnings).toBeUndefined()
    expect(fields?.normalizedOnLoad).toBeUndefined()
  })

  it('yields nothing for a file with no request', () => {
    expect(loadedTabFields(file({ requests: [] }), 'tab-id')).toBeNull()
  })

  it('clears the unreadable mark on every load (ISS-0053)', () => {
    expect(loadedTabFields(file(), 'tab-id')?.unreadableOnLoad).toBe(false)
  })

  it('clears the read-error mark on every load (ISS-0186)', () => {
    expect(loadedTabFields(file(), 'tab-id')?.readErrorOnLoad).toBe(false)
  })
})

describe('isUnreadableFile (ISS-0053)', () => {
  it('is true for a file whose content holds no request', () => {
    expect(isUnreadableFile(file({ requests: [] }))).toBe(true)
  })

  it('is false for a blank file, which holds nothing a save could destroy', () => {
    expect(isUnreadableFile(file({ requests: [], blank: true }))).toBe(false)
  })

  it('is false for a file with a request', () => {
    expect(isUnreadableFile(file())).toBe(false)
  })
})
