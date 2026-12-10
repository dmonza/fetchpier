import { describe, it, expect } from 'vitest'
import { isRequestLine, findRequestSeparators } from './separator'

describe('isRequestLine', () => {
  it('accepts a method + scheme-prefixed URL', () => {
    expect(isRequestLine('GET https://api.example.com/users')).toBe(true)
    expect(isRequestLine('POST http://localhost:3000/x')).toBe(true)
  })

  it('accepts a leading-slash path, a {{token}} URL, and a host-with-a-dot', () => {
    expect(isRequestLine('GET /api/users')).toBe(true)
    expect(isRequestLine('POST {{baseUrl}}/login HTTP/1.1')).toBe(true)
    expect(isRequestLine('DELETE api.example.com/items/1')).toBe(true)
    expect(isRequestLine('GET localhost:8080/health')).toBe(true)
  })

  it('rejects prose, headings, and single tokens (bias to not split)', () => {
    expect(isRequestLine('This is a heading')).toBe(false)
    expect(isRequestLine('### Section')).toBe(false)
    expect(isRequestLine('GET')).toBe(false)
    expect(isRequestLine('Some notes about the API')).toBe(false)
    expect(isRequestLine('- item one two')).toBe(false)
  })

  // ISS-0055: prose with a path or a dotted token in second position.
  it.each([
    'Version 2.0 released today',
    'See /docs for details',
    'Read README.md first',
    'Visit example.com today',
    'Check v1.2/notes later',
    'Update https://example.com/docs please'
  ])('rejects prose whose first word is not a method: %s', (line) => {
    expect(isRequestLine(line)).toBe(false)
  })

  it.each(['API 2.0 released', 'RELEASE 1.2.3 notes', 'GET 2.0', 'NOTE v1.2', 'GET 1.2.3'])(
    'rejects a method followed by a version-like dotted token: %s',
    (line) => {
      expect(isRequestLine(line)).toBe(false)
    }
  )

  it.each([
    // Known methods in any case (RFC 9110 + PATCH).
    'GET https://a/1',
    'get /api/users',
    'Post {{baseUrl}}/login',
    'patch api.example.com/items/1',
    'options localhost:8080',
    'Head example.com',
    'delete /x',
    'connect proxy.example.com:443',
    'trace /',
    'put api.example.com?x=1',
    // All-uppercase custom verbs.
    'PROPFIND /dav/folder',
    'VERSION-CONTROL /repo',
    'M-SEARCH http://239.255.255.250:1900/',
    'PURGE cdn.example.com/asset.js',
    // IPv4: with and without port or path.
    'GET 127.0.0.1',
    'GET 10.0.0.1:8080',
    'GET 192.168.1.10/health',
    'GET 192.168.1.10?x=1',
    // Version-like token made host-like by a port or a path.
    'GET 1.2:8080',
    'GET v1.2/notes',
    // IPv6 with a scheme.
    'GET http://[::1]:8080/health',
    'GET https://[2001:db8::1]/x',
    // localhost.
    'GET localhost',
    'GET localhost:3000/x',
    'GET LOCALHOST?x=1',
    // Letter-initial final label, no port or path.
    'GET api.example.com',
    'GET my-host.local',
    'GET example.xn--p1ai'
  ])('still accepts a request line: %s', (line) => {
    expect(isRequestLine(line)).toBe(true)
  })

  it('does not accept a bare bracketed IPv6 host (unchanged; ISS-0277)', () => {
    expect(isRequestLine('GET [::1]:8080/health')).toBe(false)
  })
})

describe('findRequestSeparators', () => {
  it('treats a ### line as a separator only when a request line follows', () => {
    const lines = ['GET https://a/1', '', '### second', 'GET https://a/2', '']
    expect(findRequestSeparators(lines)).toEqual([2])
  })

  it('does not split at a ### followed only by a bare method (empty URL; ISS-0053)', () => {
    const lines = ['GET https://a/1', '', '###', 'GET', '', '###', 'POST ', '']
    expect(findRequestSeparators(lines)).toEqual([])
  })

  it('does not split on a ### line inside a body (no request line follows)', () => {
    const lines = [
      'POST https://a/1',
      'Content-Type: text/markdown',
      '',
      '### Heading in markdown body',
      'Some prose, not a request.'
    ]
    expect(findRequestSeparators(lines)).toEqual([])
  })

  it('does not split a Markdown body at ### headings followed by prose (ISS-0055)', () => {
    const lines = [
      'POST https://api.example.com/notes',
      'Content-Type: text/markdown',
      '',
      '## Release notes',
      '',
      '### Changelog',
      'Version 2.0 released today',
      '',
      '### Fixes',
      'See /docs for details',
      '',
      '### Docs',
      'Read README.md',
      ''
    ]
    expect(findRequestSeparators(lines)).toEqual([])
  })

  it('still splits before a lowercase known method and an uppercase custom verb (ISS-0055)', () => {
    const lines = [
      'GET https://a/1',
      '',
      '### two',
      'get /api/users',
      '',
      '### three',
      'PROPFIND /dav',
      '',
      '### four',
      'GET 10.0.0.1',
      ''
    ]
    expect(findRequestSeparators(lines)).toEqual([2, 5, 8])
  })

  it('skips blank and comment lines after the ### before deciding', () => {
    const lines = [
      'GET https://a/1',
      '',
      '###',
      '',
      '# @id 9e3a4f72-1234-4abc-9def-0123456789ab',
      'GET https://a/2'
    ]
    expect(findRequestSeparators(lines)).toEqual([2])
  })

  it('finds multiple separators in a three-request file', () => {
    const lines = ['GET https://a/1', '### b', 'GET https://a/2', '### c', 'GET https://a/3']
    expect(findRequestSeparators(lines)).toEqual([1, 3])
  })

  it('does not treat a ### above the first request line as a separator (FMT-03)', () => {
    expect(findRequestSeparators(['### Login', 'GET https://a/1'])).toEqual([])
    // Metadata and comments before it do not count as a request.
    const lines = [
      '# @id 9e3a4f72-1234-4abc-9def-0123456789ab',
      '# @auth',
      '# type: bearer',
      '# @end-auth',
      '// a note',
      '',
      '###',
      'GET https://a/1'
    ]
    expect(findRequestSeparators(lines)).toEqual([])
  })

  it('still splits at the first ### after a leading one (FMT-03)', () => {
    const lines = ['### one', 'GET https://a/1', '', '### two', 'GET https://a/2']
    expect(findRequestSeparators(lines)).toEqual([3])
  })
})

// ISS-0060: a bare `###` that closes the file (nothing but blank or comment lines
// after it) is a separator with an empty remainder, so it lands in the tail and
// not in the last request's body. A labeled `### Heading` there stays body.
describe('findRequestSeparators — a trailing bare ### (ISS-0060)', () => {
  it.each([
    ['after a JSON body, with a final newline', ['POST https://a/1', '', '{"a":1}', '', '###', '']],
    ['with no final newline', ['GET https://a/1', '', '###']],
    ['right after the request line', ['GET https://a/1', '###', '']],
    ['with trailing spaces and tabs', ['GET https://a/1', '', '### \t ', '']],
    [
      'followed only by blank and comment lines',
      ['GET https://a/1', '', '###', '', '# note', '// another', '', '']
    ]
  ])('splits at a bare ### that closes the file: %s', (_name, lines) => {
    expect(findRequestSeparators(lines)).toEqual([lines.findIndex((l) => l.startsWith('###'))])
  })

  it('splits at every separator of a multi-request file that ends in a bare ###', () => {
    const lines = ['GET https://a/1', '', '###', 'GET https://a/2', '', '###', '']
    expect(findRequestSeparators(lines)).toEqual([2, 5])
  })

  it.each([
    ['a labeled heading', ['POST https://a/1', '', 'notes', '', '### Heading', '']],
    ['a labeled heading followed by comments', ['POST https://a/1', '', 'x', '### Title', '# c']],
    ['a deeper Markdown heading', ['POST https://a/1', '', 'notes', '####', '']],
    ['an indented ###', ['POST https://a/1', '', 'notes', '  ###', '']],
    ['a bare ### followed by prose', ['POST https://a/1', '', 'notes', '###', 'more prose', '']]
  ])('keeps the line in the body: %s', (_name, lines) => {
    expect(findRequestSeparators(lines)).toEqual([])
  })

  it('does not split at a bare ### above the first request line, even at EOF (FMT-03)', () => {
    expect(findRequestSeparators(['# note', '###', ''])).toEqual([])
    expect(findRequestSeparators(['###'])).toEqual([])
  })
})
