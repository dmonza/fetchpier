import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { charsetFromContentType, decodeResponseText } from './decode-text'

describe('charsetFromContentType', () => {
  it.each([
    [undefined, undefined],
    ['', undefined],
    ['application/json', undefined],
    ['text/html; charset=ISO-8859-1', 'iso-8859-1'],
    ['text/html;charset="Shift_JIS"', 'shift_jis'],
    ['text/plain; format=flowed; CHARSET = utf-8 ', 'utf-8'],
    ['text/plain; charset=', undefined],
    ['text/plain; xcharset=latin1', undefined]
  ])('%s → %s', (ct, expected) => {
    expect(charsetFromContentType(ct)).toBe(expected)
  })
})

describe('decodeResponseText', () => {
  const json = Buffer.from('{"a":1}')

  it('drops a leading UTF-8 BOM, so the text parses as JSON', () => {
    const r = decodeResponseText(
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), json]),
      'application/json'
    )
    expect(r).toEqual({ text: '{"a":1}', charset: 'utf-8' })
    expect(JSON.parse(r.text)).toEqual({ a: 1 })
  })

  it('removes only the first BOM: a U+FEFF later in the text stays', () => {
    const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0xef, 0xbb, 0xbf])
    expect(decodeResponseText(bytes, undefined).text).toBe('a\uFEFF')
  })

  it.each([
    [
      'UTF-16LE',
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{"a":"ñ"}', 'utf16le')]),
      'utf-16le'
    ],
    [
      'UTF-16BE',
      Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from('{"a":"ñ"}', 'utf16le').swap16()]),
      'utf-16be'
    ]
  ])('detects a %s body from its BOM with no charset declared', (_l, bytes, charset) => {
    expect(decodeResponseText(bytes, 'application/json')).toEqual({ text: '{"a":"ñ"}', charset })
  })

  it('lets a UTF-8 BOM win over a different declared charset', () => {
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('Mañana')])
    expect(decodeResponseText(bytes, 'text/plain; charset=iso-8859-1')).toEqual({
      text: 'Mañana',
      charset: 'utf-8'
    })
  })

  it.each([
    [
      'iso-8859-1',
      Buffer.concat([Buffer.from('Mañana café ', 'latin1'), Buffer.from([0x96, 0x85])]),
      'Mañana café –…',
      'windows-1252'
    ],
    ['windows-1252', Buffer.from([0x80, 0x20, 0x93, 0x61, 0x94]), '€ “a”', 'windows-1252'],
    ['Shift_JIS', Buffer.from([0x93, 0xfa, 0x96, 0x7b]), '日本', 'shift_jis']
  ])('decodes a body declared as %s', (label, bytes, text, charset) => {
    expect(decodeResponseText(bytes, `text/html; charset=${label}`)).toEqual({ text, charset })
  })

  // ISS-0381. The Encoding Standard's index-windows-1252 for 0x80–0x9F; the
  // five bytes it leaves undefined (0x81, 0x8D, 0x8F, 0x90, 0x9D) stay the C1
  // control of the same value. Every other byte is its own code point.
  const WINDOWS_1252_80_9F = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f' + '\u0090‘’“”•–—˜™š›œ\u009džŸ'
  const allBytes = Buffer.from(Array.from({ length: 256 }, (_v, i) => i))
  const allBytesText =
    String.fromCharCode(...Array.from({ length: 0x80 }, (_v, i) => i)) +
    WINDOWS_1252_80_9F +
    String.fromCharCode(...Array.from({ length: 0x60 }, (_v, i) => 0xa0 + i))

  it.each(['windows-1252', 'iso-8859-1', 'latin1', 'us-ascii', 'cp1252'])(
    'decodes all 256 bytes of a body declared as %s as the Encoding Standard does',
    (label) => {
      expect(decodeResponseText(allBytes, `text/plain; charset=${label}`)).toEqual({
        text: allBytesText,
        charset: 'windows-1252'
      })
    }
  )

  it('decodes a windows-1252 body longer than one chunk whole', () => {
    const bytes = Buffer.concat([Buffer.alloc(20_001, 0x80), Buffer.from('a')])
    expect(decodeResponseText(bytes, 'text/plain; charset=windows-1252').text).toBe(
      `${'€'.repeat(20_001)}a`
    )
  })

  // Some Node releases (the 22 line up to the engines floor included, early
  // 24 releases) decode windows-1252 as Latin-1: 0x80–0x9F come back as C1
  // controls while `encoding` still says windows-1252. This stand-in does the
  // same, so the product-side decode is pinned whatever runtime the gate runs on.
  describe('on a runtime that decodes windows-1252 as Latin-1', () => {
    const Real = globalThis.TextDecoder
    class Latin1Decoder extends Real {
      override decode(...args: Parameters<InstanceType<typeof Real>['decode']>): string {
        const [input] = args
        if (this.encoding !== 'windows-1252' || !ArrayBuffer.isView(input)) {
          return super.decode(...args)
        }
        return Buffer.from(input.buffer, input.byteOffset, input.byteLength).toString('latin1')
      }
    }
    beforeEach(() => vi.stubGlobal('TextDecoder', Latin1Decoder))
    afterEach(() => vi.unstubAllGlobals())

    it.each(['windows-1252', 'iso-8859-1'])(
      'still decodes 0x80–0x9F of a body declared as %s as the standard does',
      (label) => {
        expect(decodeResponseText(allBytes, `text/plain; charset=${label}`)).toEqual({
          text: allBytesText,
          charset: 'windows-1252'
        })
      }
    )

    it('leaves the other encodings to the runtime', () => {
      expect(
        decodeResponseText(Buffer.from([0x93, 0xfa, 0x96, 0x7b]), 'text/plain; charset=shift_jis')
      ).toEqual({ text: '日本', charset: 'shift_jis' })
    })
  })

  it.each([
    ['no Content-Type', undefined],
    ['no charset parameter', 'application/json'],
    ['an unknown label', 'text/plain; charset=bogus-9'],
    ['a label of the replacement encoding', 'text/plain; charset=iso-2022-kr'],
    ['x-user-defined', 'text/plain; charset=x-user-defined']
  ])('falls back to UTF-8 for %s', (_l, ct) => {
    expect(decodeResponseText(Buffer.from('José 日本'), ct)).toEqual({
      text: 'José 日本',
      charset: 'utf-8'
    })
  })

  // Runtimes differ on which of these labels they accept (Node 22 rejects
  // x-user-defined, Node 24 accepts it; neither accepts the replacement
  // labels). A decoder that accepts them all makes the fallback-by-name hold
  // whatever runtime the gate runs on.
  describe('on a runtime that accepts every label', () => {
    const Real = globalThis.TextDecoder
    class AcceptingDecoder extends Real {
      readonly #forced: string | undefined
      constructor(label = 'utf-8', options?: ConstructorParameters<typeof Real>[1]) {
        const forced = label === 'x-user-defined' || label === 'iso-2022-kr' ? label : undefined
        super(forced ? 'utf-8' : label, options)
        this.#forced = forced === 'iso-2022-kr' ? 'replacement' : forced
      }
      override get encoding(): string {
        return this.#forced ?? super.encoding
      }
      override decode(...args: Parameters<InstanceType<typeof Real>['decode']>): string {
        return this.#forced ? `decoded as ${this.#forced}` : super.decode(...args)
      }
    }
    beforeEach(() => vi.stubGlobal('TextDecoder', AcceptingDecoder))
    afterEach(() => vi.unstubAllGlobals())

    it.each([
      ['x-user-defined', 'text/plain; charset=x-user-defined'],
      ['a label of the replacement encoding', 'text/plain; charset=iso-2022-kr']
    ])('still falls back to UTF-8 for %s', (_l, ct) => {
      expect(decodeResponseText(Buffer.from('José 日本'), ct)).toEqual({
        text: 'José 日本',
        charset: 'utf-8'
      })
    })

    it('uses any other accepted label as declared', () => {
      expect(
        decodeResponseText(Buffer.from('Mañana', 'latin1'), 'text/plain; charset=iso-8859-1')
      ).toEqual({ text: 'Mañana', charset: 'windows-1252' })
    })
  })

  it('keeps invalid UTF-8 as U+FFFD under the fallback, as before', () => {
    expect(decodeResponseText(Buffer.from('Mañana', 'latin1'), undefined).text).toBe('Ma\uFFFDana')
  })

  it('decodes an empty body to an empty string', () => {
    expect(decodeResponseText(Buffer.alloc(0), 'text/plain; charset=shift_jis')).toEqual({
      text: '',
      charset: 'shift_jis'
    })
  })
})
