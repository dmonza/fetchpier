// Turning the response bytes into the body text every consumer sees (viewer,
// `fp.response`, `.runs/` history, CLI reports).
//
// Order, as the WHATWG Encoding Standard's "decode" algorithm: a leading
// byte-order mark (UTF-8, UTF-16LE, UTF-16BE) decides the encoding and is
// dropped; otherwise the `charset` parameter of `Content-Type` (RFC 9110
// §8.3.2); otherwise, or when the label is unknown or names the
// `replacement` or `x-user-defined` encoding, UTF-8. Invalid sequences
// become U+FFFD, never an error.

/** The `charset` parameter of a `Content-Type` value, lowercased, unquoted. */
export function charsetFromContentType(contentType: string | undefined): string | undefined {
  if (!contentType) return undefined
  for (const param of contentType.split(';').slice(1)) {
    const eq = param.indexOf('=')
    if (eq < 0 || param.slice(0, eq).trim().toLowerCase() !== 'charset') continue
    const value = param
      .slice(eq + 1)
      .trim()
      .replace(/^"(.*)"$/, '$1')
      .trim()
      .toLowerCase()
    return value || undefined
  }
  return undefined
}

function encodingFromBom(bytes: Uint8Array): string | undefined {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8'
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be'
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le'
  return undefined
}

function decoderFor(label: string | undefined): TextDecoder {
  if (label) {
    try {
      const decoder = new TextDecoder(label)
      // Two encodings are sent to UTF-8 by name, so the result does not depend
      // on what the runtime knows: `replacement` (iso-2022-kr and friends)
      // would turn the whole body into one U+FFFD, and `x-user-defined` maps
      // every byte above 0x7F to a private-use character with no glyph. Both
      // are worse than reading the body as UTF-8, and runtimes differ on
      // whether they accept these labels at all (Node 22 rejects
      // x-user-defined, Node 24 accepts it).
      if (decoder.encoding !== 'replacement' && decoder.encoding !== 'x-user-defined') {
        return decoder
      }
    } catch {
      // RangeError: a label this runtime does not know.
    }
  }
  return new TextDecoder('utf-8')
}

// windows-1252 is decoded here, not by the runtime. Some Node releases (the 22
// line up to the engines floor included, early 24 releases) decode it as
// Latin-1, turning 0x80–0x9F into C1 controls instead of `€`, `“`, `–`, …,
// and every label the Encoding Standard maps to it (`iso-8859-1`, `latin1`,
// `us-ascii`, `cp1252`, …) shares the defect. The runtime still resolves the
// label correctly, so only the decode moves here.
//
// The Encoding Standard's index-windows-1252 for 0x80–0x9F. The five bytes it
// leaves undefined (0x81, 0x8D, 0x8F, 0x90, 0x9D) map to the C1 control of the
// same value, as the standard's decoder does; every other byte is its own
// code point.
const WINDOWS_1252_80_9F = [
  0x20ac, 0x0081, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039,
  0x0152, 0x008d, 0x017d, 0x008f, 0x0090, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
  0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x009d, 0x017e, 0x0178
]
const WINDOWS_1252 = Uint16Array.from({ length: 256 }, (_v, byte) =>
  byte >= 0x80 && byte <= 0x9f ? (WINDOWS_1252_80_9F[byte - 0x80] as number) : byte
)
// Below the engines' argument-count limit for `String.fromCharCode(...units)`.
const CHUNK = 8192

function decodeWindows1252(bytes: Uint8Array): string {
  const units = new Uint16Array(bytes.length)
  for (let i = 0; i < bytes.length; i++) units[i] = WINDOWS_1252[bytes[i] as number] as number
  let text = ''
  for (let i = 0; i < units.length; i += CHUNK) {
    text += String.fromCharCode(...units.subarray(i, i + CHUNK))
  }
  return text
}

/**
 * Decode a response body. `charset` is the encoding actually used (the
 * WHATWG name, e.g. `windows-1252` for a declared `iso-8859-1`).
 */
export function decodeResponseText(
  bytes: Uint8Array,
  contentType: string | undefined
): { text: string; charset: string } {
  // TextDecoder's default (`ignoreBOM: false`) drops the BOM of its own encoding.
  // No BOM selects windows-1252, so its own decode has none to drop.
  const decoder = decoderFor(encodingFromBom(bytes) ?? charsetFromContentType(contentType))
  const charset = decoder.encoding
  const text = charset === 'windows-1252' ? decodeWindows1252(bytes) : decoder.decode(bytes)
  return { text, charset }
}
