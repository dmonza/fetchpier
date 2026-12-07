// Turning the response bytes into the body text every consumer sees (viewer,
// `fp.response`, `.runs/` history, CLI reports).
//
// Order, as the WHATWG Encoding Standard's "decode" algorithm: a leading
// byte-order mark (UTF-8, UTF-16LE, UTF-16BE) decides the encoding and is
// dropped; otherwise the `charset` parameter of `Content-Type` (RFC 9110
// §8.3.2); otherwise, or when the label is unknown, UTF-8. Invalid sequences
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
      // The `replacement` encoding (iso-2022-kr and friends) would turn the
      // whole body into one U+FFFD: worse than reading it as UTF-8.
      if (decoder.encoding !== 'replacement') return decoder
    } catch {
      // RangeError: a label this runtime does not know.
    }
  }
  return new TextDecoder('utf-8')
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
  const decoder = decoderFor(encodingFromBom(bytes) ?? charsetFromContentType(contentType))
  return { text: decoder.decode(bytes), charset: decoder.encoding }
}
