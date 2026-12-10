/**
 * Request-separator detection for `.http` files (`.http` round-trip fidelity).
 *
 * A `###` line is a request separator **only** when the next content line is a
 * request line. This makes the body opaque to a bare `###` (a Markdown heading,
 * a diff hunk) that is not actually starting a new request. The bias is to
 * **not** split: when in doubt the `###` line stays in the body.
 */

/**
 * A leading method token: a word, optionally hyphenated (covers custom verbs).
 * Shared with the activity-log readers, which own it (the renderer bundles them).
 */
import { METHOD_TOKEN } from '../activity-log/method-token'

/** A `###` line (optional leading whitespace, optional trailing label). */
const SEPARATOR_LINE = /^[ \t]*###/

/**
 * A bare `###` line: `###` at the start of the line, optional trailing
 * whitespace, no label. Only this form closes a file (ISS-0060).
 */
const BARE_SEPARATOR_LINE = /^###[ \t]*$/

function isComment(line: string): boolean {
  const t = line.trim()
  return t.startsWith('#') || t.startsWith('//')
}

/**
 * The methods that anchor a separator in any case: those of RFC 9110 plus PATCH
 * (RFC 5789), the same list as the parser's `KNOWN_METHODS`. Any other verb
 * anchors one only when it is all uppercase.
 */
const KNOWN_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'DELETE',
  'CONNECT',
  'OPTIONS',
  'TRACE',
  'PATCH'
])

/**
 * Can `token` be the method of a request line that starts a new request? A
 * `METHOD_TOKEN` word that is a known method in any case (`get`, `Post`), or a
 * custom verb with no lowercase letter (`PROPFIND`, `VERSION-CONTROL`). A
 * capitalized word of prose (`Version`, `See`, `Read`) is neither (ISS-0055).
 */
function isSeparatorMethod(token: string): boolean {
  if (!METHOD_TOKEN.test(token)) return false
  return KNOWN_METHODS.has(token.toUpperCase()) || !/[a-z]/.test(token)
}

/** `a.b[.c…]` labels, an optional `:port`, then the end, a path or a query. */
const DOTTED_HOST = /^([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)(:\d+)?([/?].*)?$/

/** Four dot-separated decimal labels: an IPv4 literal. */
const IPV4 = /^\d+\.\d+\.\d+\.\d+$/

/**
 * Is a dotted token a host? It is when it has an explicit `:port`, a path or a
 * query (`10.0.0.1:8080`, `v1.2/notes`), when its last label starts with a
 * letter (`api.example.com`), or when it is an IPv4 literal (`127.0.0.1`).
 * Anything else is version-like prose (`2.0`, `v1.2`, `1.2.3`; ISS-0055).
 */
function isDottedHost(token: string): boolean {
  const m = DOTTED_HOST.exec(token)
  if (m === null) return false
  const [, host, port, rest] = m
  if (port !== undefined || rest !== undefined) return true
  const lastLabel = host.slice(host.lastIndexOf('.') + 1)
  return /^[A-Za-z]/.test(lastLabel) || IPV4.test(host)
}

/**
 * Is the second token of a request line shaped like a URL? Accepts a
 * scheme-prefixed URL, a leading-slash path, a `{{token}}`, `localhost[:port]`,
 * or a dotted host (`isDottedHost`). Conservative by design.
 */
function isUrlShaped(token: string): boolean {
  if (token === '') return false
  if (/^https?:\/\//i.test(token)) return true
  if (token.startsWith('/')) return true
  if (token.startsWith('{{')) return true
  if (/^localhost(:\d+)?([/?]|$)/i.test(token)) return true
  return isDottedHost(token)
}

/**
 * True when `line` looks like an HTTP request line that starts a new request: a
 * separator method (`isSeparatorMethod`) followed by a URL-shaped token. Used to
 * anchor separators.
 */
export function isRequestLine(line: string): boolean {
  const trimmed = line.trim()
  if (trimmed === '') return false
  const parts = trimmed.split(/\s+/)
  if (parts.length < 2) return false
  if (!isSeparatorMethod(parts[0])) return false
  return isUrlShaped(parts[1])
}

/**
 * Indices of the `###` lines that are confirmed request separators: a `###`
 * line whose next content line — after its same-line label and any following
 * blank / comment lines — is a request line. Lines are LF-split file lines.
 *
 * A `###` line above the first request line is never a separator: until a
 * content line (the line the parser reads as the first request line) has been
 * seen, a `###` is a comment of the first request's metadata, so the block
 * above it is not split off and dropped (FMT-03).
 *
 * A bare `###` line (`BARE_SEPARATOR_LINE`) after the first request line that
 * is followed only by blank / comment lines up to the end of the file is also a
 * separator, with an empty remainder: it closes the file, so it lands in the
 * parser's tail instead of the last request's body (ISS-0060). A labeled
 * `### Heading`, a `####` or an indented `###` there stays body content.
 */
export function findRequestSeparators(lines: string[]): number[] {
  const out: number[] = []
  let seenRequestLine = false
  for (let i = 0; i < lines.length; i += 1) {
    if (!seenRequestLine) {
      if (lines[i].trim() !== '' && !isComment(lines[i])) seenRequestLine = true
      continue
    }
    if (!SEPARATOR_LINE.test(lines[i])) continue
    // Look ahead past blank and comment lines for the next content line.
    let j = i + 1
    while (j < lines.length && (lines[j].trim() === '' || isComment(lines[j]))) j += 1
    const closesFile = j === lines.length && BARE_SEPARATOR_LINE.test(lines[i])
    if (closesFile || (j < lines.length && isRequestLine(lines[j]))) out.push(i)
  }
  return out
}
