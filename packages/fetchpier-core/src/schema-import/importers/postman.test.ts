import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { importPostman, isPostmanCollection } from './postman'
import { serializeRequest } from '@shared/lib/http-serializer'
import { splitUrlAndParams } from '@shared/lib/query-string'
import { parseHttpFile } from '../../requests/parser'
import type { MultipartPart, SchemaImportWarning } from '@shared/types'

const here = dirname(fileURLToPath(import.meta.url))
const FIXTURES = join(here, '__fixtures__', 'postman')

const readFixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8')

describe('isPostmanCollection', () => {
  it('recognizes v2.1 schema URLs', () => {
    expect(
      isPostmanCollection({
        info: { schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }
      })
    ).toBe(true)
  })
  it('recognizes v2.0 schema URLs', () => {
    expect(
      isPostmanCollection({
        info: { schema: 'https://schema.getpostman.com/json/collection/v2.0.0/collection.json' }
      })
    ).toBe(true)
  })
  it('rejects OpenAPI-style docs', () => {
    expect(isPostmanCollection({ openapi: '3.0.0' })).toBe(false)
  })
  it('rejects v1.x schemas', () => {
    expect(
      isPostmanCollection({
        info: { schema: 'https://schema.getpostman.com/json/collection/v1.0.0/collection.json' }
      })
    ).toBe(false)
  })
})

describe('importPostman — basic collection', () => {
  const { schema, warnings } = importPostman(readFixture('basic.json'))

  it('returns 4 operations matching the file order', () => {
    expect(schema.operations).toHaveLength(4)
    expect(schema.operations.map((o) => o.displayName)).toEqual([
      'Get data',
      'Post data',
      'Update data',
      'Delete data'
    ])
  })

  it('places operations at the collection root (no folder)', () => {
    for (const op of schema.operations) {
      expect(op.folderPath).toEqual([])
    }
  })

  it('preserves method and url with postman variables intact', () => {
    const get = schema.operations[0]
    expect(get.editorState.method).toBe('GET')
    expect(get.editorState.url).toBe('{{base_url}}info')
    // `?id={{id}}` becomes a structured param
    expect(get.editorState.params).toEqual([
      expect.objectContaining({ key: 'id', value: '{{id}}', enabled: true })
    ])
  })

  it('maps raw+json bodies to bodyType=raw + rawSubtype=json', () => {
    const post = schema.operations[1]
    expect(post.editorState.bodyType).toBe('raw')
    expect(post.editorState.rawSubtype).toBe('json')
    expect(post.editorState.body).toContain('"name"')
    const ct = post.editorState.headers.find((h) => h.key.toLowerCase() === 'content-type')
    expect(ct?.value).toBe('application/json')
  })

  it('copies test scripts to postResponseScript with a warning', () => {
    const get = schema.operations[0]
    expect(get.editorState.postResponseScript).toContain('pm.test')
    expect(warnings.some((w) => w.kind === 'script-copied-asis')).toBe(true)
  })

  it('collects collection variables into envVariables, leaving the write report to the writer', () => {
    expect(schema.envVariables).toEqual({
      base_url: 'https://postman-rest-api-learner.glitch.me/',
      id: '1'
    })
    // Whether they reached an environment is only known once written (ISS-0101).
    expect(warnings.some((w) => w.kind === 'variable-collected')).toBe(false)
  })

  it('sets schema title from info.name and format=postman', () => {
    expect(schema.title).toBe('RESTful API Basics #blueprint')
    expect(schema.format).toBe('postman')
  })
})

describe('importPostman — nested collection', () => {
  const { schema, warnings } = importPostman(readFixture('nested.json'))

  it('creates subfolders mirroring postman folder hierarchy', () => {
    const listUsers = schema.operations.find((o) => o.displayName === 'List users')!
    expect(listUsers.folderPath).toEqual(['Users'])

    const upload = schema.operations.find((o) => o.displayName === 'Upload avatar')!
    expect(upload.folderPath).toEqual(['Admin'])
  })

  it('inherits collection-level bearer auth into requests', () => {
    const listUsers = schema.operations.find((o) => o.displayName === 'List users')!
    expect(listUsers.editorState.auth).toEqual({ type: 'bearer', token: 'collection-token' })
  })

  it('noauth at the request level cuts the inheritance chain', () => {
    const login = schema.operations.find((o) => o.displayName === 'Public login')!
    expect(login.editorState.auth).toEqual({ type: 'none' })
  })

  it('converts :userId path param to {{userId}}', () => {
    const getUser = schema.operations.find((o) => o.displayName === 'Get user by id')!
    expect(getUser.editorState.url).toBe('{{base_url}}/users/{{userId}}')
    expect(warnings.some((w) => w.kind === 'path-param-converted')).toBe(true)
  })

  it('maps urlencoded bodies to form fields', () => {
    const login = schema.operations.find((o) => o.displayName === 'Public login')!
    expect(login.editorState.bodyType).toBe('x-www-form-urlencoded')
    expect(login.editorState.formFields.map((f) => f.key)).toEqual(['username', 'password'])
  })

  it('maps formdata to multipart parts, a file field as a disabled empty text part with a warning', () => {
    const upload = schema.operations.find((o) => o.displayName === 'Upload avatar')!
    expect(upload.editorState.bodyType).toBe('multipart-form')
    expect(upload.editorState.body).toBe('')
    expect(
      upload.editorState.multipartParts!.map((p) => ({
        kind: p.kind,
        name: p.name,
        value: p.kind === 'text' ? p.value : undefined,
        disabled: p.disabled ?? false
      }))
    ).toEqual([
      { kind: 'text', name: 'avatar', value: '', disabled: true },
      { kind: 'text', name: 'label', value: 'primary', disabled: false }
    ])
    const placeholder = warnings.filter((w) => w.kind === 'body-binary-placeholder')
    expect(placeholder.some((w) => w.message.includes('"avatar"'))).toBe(true)
  })

  it('normalizes graphql bodies to json payloads', () => {
    const search = schema.operations.find((o) => o.displayName === 'Search')!
    expect(search.editorState.bodyType).toBe('raw')
    expect(search.editorState.rawSubtype).toBe('json')
    expect(JSON.parse(search.editorState.body)).toEqual({
      query: 'query Ping { ping }',
      variables: { x: 1 }
    })
  })

  it('harvests collection + folder-level variables', () => {
    expect(schema.envVariables).toMatchObject({
      base_url: 'https://api.example.com',
      admin_role: 'superuser'
    })
  })

  it('copies prerequest scripts separately', () => {
    const listUsers = schema.operations.find((o) => o.displayName === 'List users')!
    expect(listUsers.editorState.preRequestScript).toContain('before list')
  })
})

describe('importPostman — v2.0 collection', () => {
  const { schema } = importPostman(readFixture('v2_0.json'))

  it('normalizes string request to {method, url}', () => {
    const ping = schema.operations.find((o) => o.displayName === 'Ping')!
    expect(ping.editorState.method).toBe('GET')
    expect(ping.editorState.url).toBe('https://api.example.com/ping')
  })

  it('handles raw body without language', () => {
    const echo = schema.operations.find((o) => o.displayName === 'Echo')!
    expect(echo.editorState.bodyType).toBe('raw')
    expect(echo.editorState.body).toBe('hello')
  })

  it('maps collection-level basic auth across all requests', () => {
    for (const op of schema.operations) {
      expect(op.editorState.auth).toEqual({
        type: 'basic',
        username: 'alice',
        password: 'wonder'
      })
    }
  })
})

describe('importPostman — error handling', () => {
  it('throws on invalid JSON', () => {
    expect(() => importPostman('not json')).toThrow(/Invalid Postman JSON/)
  })
  it('throws when info.schema is not a postman URL', () => {
    const payload = JSON.stringify({
      info: { name: 'x', schema: 'https://example.com/other.json' },
      item: []
    })
    expect(() => importPostman(payload)).toThrow(/Not a recognizable Postman collection/)
  })
})

// ── Coverage-gap additions (REQ-0055 §4.3.5) ───────────────────────────────

const POSTMAN_V21_SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json'

function makeMinimalCollection(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    info: { name: 'minimal', schema: POSTMAN_V21_SCHEMA },
    item: [],
    ...extra
  })
}

describe('importPostman — malformed and edge inputs', () => {
  it('rejects an empty string with the "invalid JSON" path', () => {
    expect(() => importPostman('')).toThrow(/Invalid Postman JSON/)
  })

  it('warns when info.schema points to an unknown postman minor version', () => {
    const payload = JSON.stringify({
      info: {
        name: 'X',
        schema: 'https://schema.getpostman.com/json/collection/v2.5.0/collection.json'
      },
      item: []
    })
    const { warnings } = importPostman(payload)
    expect(
      warnings.some(
        (w) => w.kind === 'unknown-field' && /Unrecognized Postman schema/.test(w.message)
      )
    ).toBe(true)
  })

  it('handles a missing item array gracefully', () => {
    const payload = JSON.stringify({
      info: { name: 'X', schema: POSTMAN_V21_SCHEMA }
    })
    const { schema } = importPostman(payload)
    expect(schema.operations).toEqual([])
  })

  it('tolerates a request given as a bare URL string', () => {
    const payload = JSON.stringify({
      info: { name: 'X', schema: POSTMAN_V21_SCHEMA },
      item: [{ name: 'String request', request: 'https://example.com/ping' }]
    })
    const { schema } = importPostman(payload)
    expect(schema.operations).toHaveLength(1)
    expect(schema.operations[0].editorState.method).toBe('GET')
    expect(schema.operations[0].editorState.url).toBe('https://example.com/ping')
  })

  // IMP-24: the v2.x schema allows `header` to be a plain string.
  it('parses a string header line by line and keeps the rest of the collection', () => {
    const payload = JSON.stringify({
      info: { name: 'X', schema: POSTMAN_V21_SCHEMA },
      item: [
        {
          name: 'r1',
          request: {
            method: 'GET',
            url: 'https://example.com/a',
            header: 'Accept: application/json\r\nX-Trace: a:b \n\nno colon here\n: empty name\n'
          }
        },
        { name: 'r2', request: { method: 'GET', url: 'https://example.com/b' } }
      ]
    })
    const { schema, warnings } = importPostman(payload)
    expect(schema.operations.map((o) => o.name)).toEqual(['r1', 'r2'])
    expect(
      schema.operations[0].editorState.headers.map((h) => [h.key, h.value, h.enabled])
    ).toEqual([
      ['Accept', 'application/json', true],
      ['X-Trace', 'a:b', true]
    ])
    expect(warnings.filter((w) => w.kind === 'skipped-operation')).toEqual([])
  })

  it.each([
    ['an object', { key: 'A', value: '1' }],
    ['a number', 42]
  ])('a header given as %s is no headers, not a dropped request', (_label, header) => {
    const payload = JSON.stringify({
      info: { name: 'X', schema: POSTMAN_V21_SCHEMA },
      item: [{ name: 'r1', request: { method: 'GET', url: 'https://example.com/a', header } }]
    })
    const { schema } = importPostman(payload)
    expect(schema.operations).toHaveLength(1)
    expect(schema.operations[0].editorState.headers).toEqual([])
  })

  // IMP-25: Postman semantics — a disabled variable is not active; values are text.
  it('skips disabled variables and turns non-string values into text', () => {
    const payload = JSON.stringify({
      info: { name: 'X', schema: POSTMAN_V21_SCHEMA },
      variable: [
        { key: 'off', value: 'x', disabled: true },
        { key: 'port', value: 8080 },
        { key: 'flag', value: false },
        { key: 'nothing', value: null },
        { key: 'missing' },
        { key: 'on', value: 'y', disabled: false }
      ],
      item: [
        {
          name: 'f',
          variable: [{ key: 'off', value: 'from-folder' }],
          item: []
        }
      ]
    })
    const { schema } = importPostman(payload)
    expect(schema.envVariables).toEqual({
      port: '8080',
      flag: 'false',
      nothing: '',
      missing: '',
      on: 'y',
      // A disabled root variable does not claim the key: the enabled folder one is used.
      off: 'from-folder'
    })
  })

  // ISS-0187: the root's variables come first, then the items depth-first in document order.
  it('resolves duplicate variable keys root first, then items depth-first in document order', () => {
    const payload = JSON.stringify({
      info: { name: 'X', schema: POSTMAN_V21_SCHEMA },
      variable: [{ key: 'token', value: 'from-root' }],
      item: [
        {
          name: 'A',
          variable: [{ key: 'token', value: 'from-A' }],
          item: [
            {
              name: 'A1',
              variable: [{ key: 'baseUrl', value: 'https://nested.example.com' }],
              item: []
            }
          ]
        },
        {
          name: 'B',
          variable: [{ key: 'baseUrl', value: 'https://sibling.example.com' }],
          item: []
        }
      ]
    })
    const { schema } = importPostman(payload)
    expect(schema.envVariables).toEqual({
      token: 'from-root',
      // A1 (nested in the first folder) is visited before its parent's next sibling B.
      baseUrl: 'https://nested.example.com'
    })
  })

  it('skips items with no request at all', () => {
    const payload = JSON.stringify({
      info: { name: 'X', schema: POSTMAN_V21_SCHEMA },
      item: [{ name: 'Just a folder', item: [] }, { name: 'No request here' }]
    })
    const { schema } = importPostman(payload)
    expect(schema.operations).toHaveLength(0)
  })

  it('converts ":pathParam" Postman style to "{{pathParam}}" with a warning', () => {
    const payload = JSON.stringify({
      info: { name: 'X', schema: POSTMAN_V21_SCHEMA },
      item: [
        {
          name: 'Get user',
          request: {
            method: 'GET',
            header: [],
            url: {
              raw: 'https://api.example.com/users/:userId',
              host: ['api', 'example', 'com'],
              path: ['users', ':userId']
            }
          }
        }
      ]
    })
    const { schema, warnings } = importPostman(payload)
    expect(schema.operations[0].editorState.url).toContain('{{userId}}')
    expect(warnings.some((w) => w.kind === 'path-param-converted')).toBe(true)
  })

  it('ignores Postman saved response examples and reports the count', () => {
    const payload = JSON.stringify({
      info: { name: 'X', schema: POSTMAN_V21_SCHEMA },
      item: [
        {
          name: 'GET',
          request: { method: 'GET', url: 'https://x/y' },
          response: [{ name: 'sample-1' }, { name: 'sample-2' }]
        }
      ]
    })
    const { warnings } = importPostman(payload)
    expect(warnings.some((w) => w.kind === 'response-example-ignored' && /2/.test(w.message))).toBe(
      true
    )
  })

  it('imports a v2.0 collection without warnings about minor version', () => {
    const payload = JSON.stringify({
      info: {
        name: 'X',
        schema: 'https://schema.getpostman.com/json/collection/v2.0.0/collection.json'
      },
      item: [{ name: 'GET', request: { method: 'GET', url: 'https://x/' } }]
    })
    const { warnings, schema } = importPostman(payload)
    expect(schema.operations).toHaveLength(1)
    expect(
      warnings.some(
        (w) => w.kind === 'unknown-field' && /Unrecognized Postman schema/.test(w.message)
      )
    ).toBe(false)
  })

  it('treats empty info object as a valid collection (schema field absent)', () => {
    expect(() => importPostman(makeMinimalCollection({ info: {} as never }))).toThrow(
      /Not a recognizable Postman collection/
    )
  })
})

describe('importPostman — form-data bodies', () => {
  function importFormData(formdata: unknown, header: unknown[] = []) {
    const payload = JSON.stringify({
      info: { name: 'X', schema: POSTMAN_V21_SCHEMA },
      item: [
        {
          name: 'Upload',
          request: {
            method: 'POST',
            url: 'https://api.example.com/upload',
            header,
            body: { mode: 'formdata', formdata }
          }
        }
      ]
    })
    return importPostman(payload)
  }

  /** The parts as the editor model holds them, without the UI-local ids. */
  function shape(parts: MultipartPart[] | undefined) {
    return (parts ?? []).map((p) => ({
      kind: p.kind,
      name: p.name,
      value: p.kind === 'text' ? p.value : undefined,
      contentType: p.contentType,
      disabled: p.disabled ?? false
    }))
  }

  it('maps text entries to enabled text parts in order, with no raw body and no added Content-Type', () => {
    const { schema, warnings } = importFormData([
      { key: 'a', value: '1', type: 'text' },
      { key: 'b', value: '2' }
    ])
    const state = schema.operations[0].editorState
    expect(state.bodyType).toBe('multipart-form')
    expect(state.body).toBe('')
    expect(shape(state.multipartParts)).toEqual([
      { kind: 'text', name: 'a', value: '1', contentType: undefined, disabled: false },
      { kind: 'text', name: 'b', value: '2', contentType: undefined, disabled: false }
    ])
    expect(state.headers.some((h) => h.key.toLowerCase() === 'content-type')).toBe(false)
    expect(warnings.some((w) => w.kind === 'body-binary-placeholder')).toBe(false)
  })

  it('keeps a disabled entry as a disabled part instead of writing it into the body', () => {
    const { schema } = importFormData([
      { key: 'a', value: '1' },
      { key: 'b', value: '2', disabled: true }
    ])
    const state = schema.operations[0].editorState
    expect(shape(state.multipartParts).map((p) => [p.name, p.disabled])).toEqual([
      ['a', false],
      ['b', true]
    ])
    expect(state.body).not.toContain('disabled')
  })

  it("keeps each entry's contentType, text and file alike", () => {
    const { schema } = importFormData([
      { key: 'meta', value: '{"x":1}', contentType: 'application/json' },
      { key: 'doc', type: 'file', src: '/home/someone/doc.pdf', contentType: 'application/pdf' }
    ])
    expect(shape(schema.operations[0].editorState.multipartParts)).toEqual([
      {
        kind: 'text',
        name: 'meta',
        value: '{"x":1}',
        contentType: 'application/json',
        disabled: false
      },
      { kind: 'text', name: 'doc', value: '', contentType: 'application/pdf', disabled: true }
    ])
  })

  it('turns a file entry into a disabled empty text part named after the field, never carrying its src', () => {
    const { schema, warnings } = importFormData([
      { key: 'avatar', type: 'file', src: ['/home/someone/a.png', '/home/someone/b.png'] }
    ])
    const parts = schema.operations[0].editorState.multipartParts!
    expect(shape(parts)).toEqual([
      { kind: 'text', name: 'avatar', value: '', contentType: undefined, disabled: true }
    ])
    expect(JSON.stringify(schema.operations[0])).not.toContain('/home/someone')
    const placeholder = warnings.filter((w) => w.kind === 'body-binary-placeholder')
    expect(placeholder).toHaveLength(1)
    expect(placeholder[0].message).toContain('"avatar"')
    expect(placeholder[0].location).toBe('/Upload')
  })

  it('maps an empty formdata list to a multipart body with no parts', () => {
    const { schema } = importFormData([])
    const state = schema.operations[0].editorState
    expect(state.bodyType).toBe('multipart-form')
    expect(state.multipartParts).toEqual([])
  })

  it('skips entries without a string key and stringifies non-string values', () => {
    const { schema } = importFormData([
      null,
      { value: 'orphan' },
      { key: 'n', value: 42 },
      { key: 'flag', value: true },
      { key: 'empty' }
    ])
    expect(
      shape(schema.operations[0].editorState.multipartParts).map((p) => [p.name, p.value])
    ).toEqual([
      ['n', '42'],
      ['flag', 'true'],
      ['empty', '']
    ])
  })

  it('round-trips through the .http file: same parts, no raw JSON body, no manual multipart header', () => {
    const { schema } = importFormData(
      [
        { key: 'a', value: '1' },
        { key: 'b', value: '2', disabled: true },
        { key: 'note', value: 'line one\nline two', contentType: 'text/plain' },
        { key: 'f', type: 'file', src: '/tmp/f.bin' }
      ],
      [{ key: 'Content-Type', value: 'multipart/form-data' }]
    )
    const state = schema.operations[0].editorState
    const text = serializeRequest(state)
    expect(text).not.toContain('@rawSubtype')
    expect(text).not.toContain('# disabled:')
    expect(text).not.toMatch(/^Content-Type: multipart\/form-data$/m)
    const loaded = parseHttpFile(text).requests[0]
    expect(loaded.bodyType).toBe('multipart-form')
    expect(shape(loaded.multipartParts)).toEqual(shape(state.multipartParts))
  })

  describe('line breaks in a key or content type (ISS-0191)', () => {
    /** Serializes the imported request and parses it back, as the writer and the next load do. */
    function roundTrip(formdata: unknown[]) {
      const { schema, warnings } = importFormData(formdata)
      const state = schema.operations[0].editorState
      const loaded = parseHttpFile(serializeRequest(state)).requests
      return { state, warnings, loaded }
    }

    const lineBreakWarnings = (warnings: SchemaImportWarning[]) =>
      warnings.filter((w) => w.kind === 'other' && w.message.includes('line break'))

    it('skips an enabled entry whose key holds LF, keeps the request and the other parts', () => {
      const { state, warnings, loaded } = roundTrip([
        { key: 'a\nb', value: '1' },
        { key: 'c', value: '2' }
      ])
      expect(shape(state.multipartParts)).toEqual([
        { kind: 'text', name: 'c', value: '2', contentType: undefined, disabled: false }
      ])
      const w = lineBreakWarnings(warnings)
      expect(w).toHaveLength(1)
      expect(w[0].message).toContain('"a\\nb"')
      expect(w[0].message).toContain('entry 1')
      expect(w[0].message).not.toMatch(/[\r\n]/)
      expect(w[0].location).toBe('/Upload')
      expect(loaded).toHaveLength(1)
      expect(shape(loaded[0].multipartParts)).toEqual(shape(state.multipartParts))
    })

    it('skips a disabled entry whose key holds LF instead of writing a split marker line', () => {
      const { state, warnings, loaded } = roundTrip([
        { key: 'x', value: '0' },
        { key: 'a\nb', value: '1', disabled: true }
      ])
      expect(shape(state.multipartParts).map((p) => p.name)).toEqual(['x'])
      const w = lineBreakWarnings(warnings)
      expect(w).toHaveLength(1)
      expect(w[0].message).toContain('entry 2')
      expect(shape(loaded[0].multipartParts)).toEqual(shape(state.multipartParts))
    })

    it('skips an entry whose key holds a lone CR', () => {
      const { state, warnings } = roundTrip([{ key: 'a\rb', value: '1' }])
      expect(state.multipartParts).toEqual([])
      expect(lineBreakWarnings(warnings)).toHaveLength(1)
    })

    it('skips a file entry whose key holds a line break with no placeholder warning', () => {
      const { state, warnings } = roundTrip([{ key: 'up\nload', type: 'file', src: '/tmp/x' }])
      expect(state.multipartParts).toEqual([])
      expect(warnings.some((w) => w.kind === 'body-binary-placeholder')).toBe(false)
      expect(lineBreakWarnings(warnings)).toHaveLength(1)
    })

    it('drops a content type holding a line break, keeps the part, and adds no forged part', () => {
      const { state, warnings, loaded } = roundTrip([
        { key: 'a', value: '1', contentType: 'text/plain\n# @multipart-part name=z type=text' },
        { key: 'b', value: '2', contentType: 'application/json\r' }
      ])
      expect(shape(state.multipartParts)).toEqual([
        { kind: 'text', name: 'a', value: '1', contentType: undefined, disabled: false },
        { kind: 'text', name: 'b', value: '2', contentType: undefined, disabled: false }
      ])
      const w = lineBreakWarnings(warnings)
      expect(w).toHaveLength(2)
      expect(w[0].message).toContain('"a"')
      expect(w[0].message).toContain('content type')
      expect(w.every((x) => !/[\r\n]/.test(x.message))).toBe(true)
      expect(shape(loaded[0].multipartParts)).toEqual(shape(state.multipartParts))
    })
  })
})

describe('importPostman — query parameters', () => {
  const RAW =
    'https://api.example.com/search?q=hello%20world&redirect=https%3A%2F%2Fx.example.com&wsdl'

  function importUrl(url: unknown) {
    const payload = JSON.stringify({
      info: { name: 'X', schema: POSTMAN_V21_SCHEMA },
      item: [{ name: 'Search', request: { method: 'GET', url } }]
    })
    return importPostman(payload)
  }

  /** import → serialize → load: the URL the .http file stores, and its params read back. */
  function roundTrip(url: unknown) {
    const { schema } = importUrl(url)
    const state = schema.operations[0].editorState
    const loaded = parseHttpFile(serializeRequest(state)).requests[0].url
    return { state, loaded, reloaded: splitUrlAndParams(loaded).params }
  }

  const structured = {
    raw: RAW,
    protocol: 'https',
    host: ['api', 'example', 'com'],
    path: ['search'],
    query: [
      { key: 'q', value: 'hello%20world' },
      { key: 'redirect', value: 'https%3A%2F%2Fx.example.com' },
      { key: 'wsdl', value: null }
    ]
  }

  it.each([
    ['structured query[]', structured],
    ['raw string URL', RAW]
  ])('decodes each key and value once and keeps a bare flag valueless (%s)', (_label, url) => {
    const { state, loaded, reloaded } = roundTrip(url)
    expect(state.params.map(({ key, value, valueless }) => ({ key, value, valueless }))).toEqual([
      { key: 'q', value: 'hello world', valueless: undefined },
      { key: 'redirect', value: 'https://x.example.com', valueless: undefined },
      { key: 'wsdl', value: '', valueless: true }
    ])
    expect(loaded).toBe(
      'https://api.example.com/search?q=hello%20world&redirect=https%3A%2F%2Fx.example.com&wsdl'
    )
    expect(reloaded.map(({ key, value }) => ({ key, value }))).toEqual([
      { key: 'q', value: 'hello world' },
      { key: 'redirect', value: 'https://x.example.com' },
      { key: 'wsdl', value: '' }
    ])
  })

  it('keeps {{tokens}} verbatim while decoding the literal around them', () => {
    const { state } = roundTrip({
      raw: 'https://x/y?k={{a%b}}%20tail',
      query: [{ key: 'k', value: '{{a%b}}%20tail' }]
    })
    expect(state.params[0]).toMatchObject({ key: 'k', value: '{{a%b}} tail' })
    expect(state.params[0].malformed).toBeUndefined()
  })

  it.each([
    [
      'structured query[]',
      {
        raw: 'https://x/y?bad=%E0&ok=1',
        query: [
          { key: 'bad', value: '%E0' },
          { key: 'ok', value: '1' }
        ]
      }
    ],
    ['raw string URL', 'https://x/y?bad=%E0&ok=1']
  ])('keeps a malformed pair raw, flags it, and warns (%s)', (_label, url) => {
    const { schema, warnings } = importUrl(url)
    const params = schema.operations[0].editorState.params
    expect(params[0]).toMatchObject({ key: 'bad', value: '%E0', malformed: true })
    expect(params[1]).toMatchObject({ key: 'ok', value: '1' })
    expect(params[1].malformed).toBeUndefined()
    expect(warnings.some((w) => w.kind === 'other' && /bad/.test(w.message))).toBe(true)
  })
})

// ISS-0103: a path variable's value (`url.variable`) reaches the URL instead of being dropped.
describe('importPostman — path variable values', () => {
  type UrlVar = { key?: string; value?: unknown; disabled?: boolean }
  const collection = (
    url: Record<string, unknown>,
    extra: { variable?: UrlVar[]; item?: unknown[] } = {}
  ): string =>
    JSON.stringify({
      info: { name: 'X', schema: POSTMAN_V21_SCHEMA },
      ...(extra.variable && { variable: extra.variable }),
      item: extra.item ?? [{ name: 'Get user', request: { method: 'GET', header: [], url } }]
    })
  const pathWarning = (warnings: { kind: string; message: string }[]) =>
    warnings.filter((w) => w.kind === 'path-param-converted')

  it('inlines the value, so a same-name collection variable does not take its place', () => {
    const { schema, warnings } = importPostman(
      collection(
        {
          raw: '{{baseUrl}}/users/:id',
          path: ['users', ':id'],
          variable: [{ key: 'id', value: '42' }]
        },
        { variable: [{ key: 'id', value: 'collection-level-999' }] }
      )
    )
    const op = schema.operations[0]
    expect(op.editorState.url).toBe('{{baseUrl}}/users/42')
    expect(op.request.url).toBe('{{baseUrl}}/users/42')
    expect(pathWarning(warnings)).toHaveLength(0)
  })

  it('keeps a value that is itself a {{variable}} as written', () => {
    const { schema } = importPostman(
      collection({ raw: '{{baseUrl}}/users/:id', variable: [{ key: 'id', value: '{{userId}}' }] })
    )
    expect(schema.operations[0].editorState.url).toBe('{{baseUrl}}/users/{{userId}}')
  })

  it('encodes /, ?, # and whitespace in the value, leaving {{tokens}} and % untouched', () => {
    const { schema } = importPostman(
      collection({
        raw: 'https://api.example.com/files/:name/meta',
        variable: [{ key: 'name', value: 'a/b?c#d e\tf{{x/y}}50%25' }]
      })
    )
    expect(schema.operations[0].editorState.url).toBe(
      'https://api.example.com/files/a%2Fb%3Fc%23d%20e%09f{{x/y}}50%25/meta'
    )
  })

  it('writes a number value with its spelling', () => {
    const { schema } = importPostman(
      collection({ raw: 'https://api.example.com/users/:id', variable: [{ key: 'id', value: 7 }] })
    )
    expect(schema.operations[0].editorState.url).toBe('https://api.example.com/users/7')
  })

  it.each([
    ['an empty value', [{ key: 'id', value: '' }]],
    ['a null value', [{ key: 'id', value: null }]],
    ['a disabled entry', [{ key: 'id', value: '42', disabled: true }]],
    ['no entry for the name', [{ key: 'other', value: '42' }]],
    ['no variable list', undefined]
  ])('keeps {{name}} and names it in the warning for %s', (_label, variable) => {
    const { schema, warnings } = importPostman(
      collection({ raw: 'https://api.example.com/users/:id', ...(variable && { variable }) })
    )
    expect(schema.operations[0].editorState.url).toBe('https://api.example.com/users/{{id}}')
    const [w] = pathWarning(warnings)
    expect(w).toBeDefined()
    expect(w.message).toMatch(/1 path parameter/)
    expect(w.message).toMatch(/no value/)
    expect(w.message).toContain('id')
    expect(w.message).not.toMatch(/collection or folder variable/)
  })

  it('names only the path variables left without a value', () => {
    const { schema, warnings } = importPostman(
      collection({
        raw: 'https://api.example.com/orgs/:orgId/users/:userId',
        variable: [{ key: 'orgId', value: 'acme' }]
      })
    )
    expect(schema.operations[0].editorState.url).toBe(
      'https://api.example.com/orgs/acme/users/{{userId}}'
    )
    const [w] = pathWarning(warnings)
    expect(w.message).toContain('userId')
    expect(w.message).not.toContain('orgId')
  })

  it('names an unvalued path variable that collides with a collection or folder variable', () => {
    const { warnings } = importPostman(
      collection(
        {},
        {
          variable: [{ key: 'id', value: '999' }],
          item: [
            { name: 'Get user', request: { method: 'GET', url: 'https://x.test/users/:id' } },
            {
              name: 'Folder',
              variable: [{ key: 'tenant', value: 't1' }],
              item: [{ name: 'T', request: { method: 'GET', url: 'https://x.test/t/:tenant' } }]
            },
            { name: 'Other', request: { method: 'GET', url: 'https://x.test/o/:other' } }
          ]
        }
      )
    )
    const [w] = pathWarning(warnings)
    expect(w.message).toMatch(/3 path parameter/)
    expect(w.message).toMatch(/id, tenant, other/)
    expect(w.message).toMatch(/"id", "tenant".*collection or folder variable/)
    expect(w.message).not.toMatch(/"other"/)
  })

  it('does not report a collision for a name only the object prototype has', () => {
    const { warnings } = importPostman(collection({ raw: 'https://x.test/a/:constructor' }))
    const [w] = pathWarning(warnings)
    expect(w.message).toContain('constructor')
    expect(w.message).not.toMatch(/collection or folder variable/)
  })

  it('inlines the value when the URL is rebuilt from its parts (no raw)', () => {
    const { schema } = importPostman(
      collection({
        protocol: 'https',
        host: ['api', 'example', 'com'],
        path: ['users', ':id'],
        variable: [{ key: 'id', value: '42' }]
      })
    )
    expect(schema.operations[0].editorState.url).toBe('https://api.example.com/users/42')
  })
})

describe('importPostman — collection and folder scripts', () => {
  const ev = (listen: string, exec: unknown, disabled?: boolean) => ({
    listen,
    script: { type: 'text/javascript', exec },
    ...(disabled !== undefined && { disabled })
  })
  const req = (name = 'Get user', event?: unknown[]) => ({
    name,
    ...(event && { event }),
    request: { method: 'GET', header: [], url: { raw: 'https://api.example.com/users' } }
  })
  const collection = (root: { event?: unknown; item: unknown[] }): string =>
    JSON.stringify({
      info: { name: 'Team API', schema: POSTMAN_V21_SCHEMA },
      ...(root.event !== undefined && { event: root.event }),
      item: root.item
    })
  const notImported = (warnings: { kind: string; message: string; location?: string }[]) =>
    warnings.filter((w) => w.kind === 'script-not-imported')

  it('reports a collection-level pre-request script it does not import (issue example)', () => {
    const { schema, warnings } = importPostman(
      collection({
        event: [ev('prerequest', ['fp.environment.set("token","x")'])],
        item: [req()]
      })
    )
    const op = schema.operations[0]
    expect(op.editorState.preRequestScript).toBe('')
    expect(op.editorState.postResponseScript).toBe('')
    const w = notImported(warnings)
    expect(w).toHaveLength(1)
    expect(w[0].message).toContain('Pre-request script')
    expect(w[0].message).toContain('collection "Team API"')
    expect(w[0].message).toContain('was not imported')
    expect(w[0].location).toBeUndefined()
  })

  it('reports a folder-level test script with the folder as location', () => {
    const { warnings } = importPostman(
      collection({
        item: [{ name: 'Users', event: [ev('test', 'fp.test("ok", () => {})')], item: [req()] }]
      })
    )
    const w = notImported(warnings)
    expect(w).toHaveLength(1)
    expect(w[0].message).toContain('Test script')
    expect(w[0].message).toContain('folder "Users"')
    expect(w[0].location).toBe('Users')
  })

  it('reports each container once, naming every kind, nested folders by path', () => {
    const { warnings } = importPostman(
      collection({
        event: [ev('prerequest', ['a()']), ev('test', ['b()']), ev('test', ['c()'])],
        item: [
          {
            name: 'A',
            item: [{ name: 'B', event: [ev('prerequest', 'd()')], item: [] }, req()]
          }
        ]
      })
    )
    const w = notImported(warnings)
    expect(w).toHaveLength(2)
    expect(w[0].message).toContain('Pre-request and test scripts of collection "Team API"')
    expect(w[0].message).toContain('were not imported')
    expect(w[1].location).toBe('A/B')
    expect(w[1].message).toContain('Pre-request script of folder "A/B"')
  })

  it('adds no warning when only requests carry scripts', () => {
    const { schema, warnings } = importPostman(
      collection({
        item: [{ name: 'Users', item: [req('Get user', [ev('prerequest', 'x()')])] }]
      })
    )
    expect(notImported(warnings)).toHaveLength(0)
    expect(schema.operations[0].editorState.preRequestScript).toBe('x()')
  })

  it('ignores disabled, empty, unknown and malformed ancestor events without throwing', () => {
    const { schema, warnings } = importPostman(
      collection({
        event: [
          ev('prerequest', ['a()'], true),
          ev('test', ['   ', '']),
          ev('beforeAll', ['b()']),
          ev('prerequest', 42),
          null
        ],
        item: [
          { name: 'Odd', event: 'not-an-array', item: [req()] },
          { name: 'Odd2', event: [{ listen: 'test' }], item: [] }
        ]
      })
    )
    expect(schema.operations).toHaveLength(1)
    expect(notImported(warnings)).toHaveLength(0)
  })

  it('keeps a request its own scripts, unchanged, inside a folder that has scripts', () => {
    const { schema, warnings } = importPostman(
      collection({
        item: [
          {
            name: 'Users',
            event: [ev('prerequest', 'folderPre()'), ev('test', 'folderTest()')],
            item: [req('Get user', [ev('prerequest', 'own()')])]
          }
        ]
      })
    )
    const op = schema.operations[0]
    expect(op.editorState.preRequestScript).toBe('own()')
    expect(op.editorState.postResponseScript).toBe('')
    const w = notImported(warnings)
    expect(w).toHaveLength(1)
    expect(w[0].message).toContain('Pre-request and test scripts of folder "Users"')
  })
})
