import type { MultipartPart } from '../types'

/**
 * Pure formatting helpers shared by the multipart encoder (in core) and the
 * `.http` serializer's wire-preview renderer, so the on-disk preview and the
 * actual wire output are byte-identical for the same parts list.
 *
 * Lives under `src/shared/lib/` because both the renderer-facing serializer
 * (which sees no Node) and the core encoder (which reads files in Node) need
 * the same string formatting. Keep this file pure-string: no `Buffer`, no
 * filesystem, no environment.
 */

/**
 * Backslash-escape `"` and `\` in a quoted-string value (RFC 7230
 * quoted-string rules). CR/LF rejection is enforced upstream at validation
 * time, since they are invalid in a header line at all.
 */
export function escapeQuoted(input: string): string {
  return input.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * Quote a wire-filename for the `filename=` parameter of a multipart part
 * (RFC 7578 §4.2): the name goes as is, in UTF-8 (non-ASCII included), the
 * way the WHATWG form encoding sends it. `"` becomes `%22`, as there, so a
 * receiver that does not unescape quoted-strings still sees the whole value;
 * `\` is backslash-escaped, the quoted-string rule every receiver that does
 * unescape applies (a raw one would be dropped, and a trailing one would
 * escape the closing quote). CR/LF are rejected by the caller.
 */
function quoteFilename(input: string): string {
  return input.replace(/\\/g, '\\\\').replace(/"/g, '%22')
}

/**
 * Build the `Content-Disposition` header value for one part. Always emits
 * `form-data; name="..."`; for file parts also emits one
 * `filename="<UTF-8 name>"`. Never `filename*`: RFC 7578 §4.2 says it MUST
 * NOT be used in multipart/form-data.
 *
 * Throws if the part name or filename contains CR/LF (which is invalid on
 * a header line). Callers in the encoder treat the throw as
 * `MULTIPART_INVALID_PART`; callers in the serializer treat it the same way.
 */
export function encodeContentDisposition(part: MultipartPart, wireFilename?: string): string {
  if (part.name.includes('\r') || part.name.includes('\n')) {
    throw new Error(`Multipart part name contains CR or LF: ${JSON.stringify(part.name)}`)
  }
  let header = `form-data; name="${escapeQuoted(part.name)}"`
  if (part.kind === 'file' && wireFilename !== undefined) {
    if (wireFilename.includes('\r') || wireFilename.includes('\n')) {
      throw new Error(`Multipart filename contains CR or LF: ${JSON.stringify(wireFilename)}`)
    }
    header += `; filename="${quoteFilename(wireFilename)}"`
  }
  return header
}

/** Resolve the wire-`filename` for a file part: explicit override → staged original. */
export function resolveWireFilename(part: MultipartPart & { kind: 'file' }): string {
  if (part.filename && part.filename.length > 0) return part.filename
  return part.file.originalName
}

/**
 * Resolve the wire-`Content-Type` for a single part. For file parts: explicit
 * override → staged mime → `application/octet-stream`. For text parts: only
 * the explicit override is emitted (absence means receivers default to
 * `text/plain;charset=US-ASCII` per RFC 7578 §4.4).
 */
export function resolvePartContentType(part: MultipartPart): string | undefined {
  if (part.kind === 'file') {
    if (part.contentType && part.contentType.trim()) return part.contentType.trim()
    if (part.file.mimeType && part.file.mimeType.trim()) return part.file.mimeType.trim()
    return 'application/octet-stream'
  }
  if (part.contentType && part.contentType.trim()) return part.contentType.trim()
  return undefined
}

/** Format a byte count as a stable, human-readable size for the wire-preview. */
export function humanReadableSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return `${bytes} B`
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

/**
 * Unquoted-token character set for `.http` `# @multipart-part` attribute
 * values per REQ §5.2. Values matching this set are emitted bare; others are
 * quoted with `"..."` and `\"` / `\\` escapes.
 */
const UNQUOTED_TOKEN = /^[A-Za-z0-9._/+\-{}@*]+$/

/**
 * Serialise an attribute value for a `# @multipart-part` marker line.
 * Returns the bare token when safe, otherwise a quoted-string with `"` and
 * `\` escaped.
 */
export function serializeAttributeValue(value: string): string {
  if (value !== '' && UNQUOTED_TOKEN.test(value)) return value
  return `"${escapeQuoted(value)}"`
}
