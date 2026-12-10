/**
 * Single source of truth for the `{{variable}}` token grammar.
 *
 * One grammar definition is consumed by three sites that must stay symmetric
 * (REQ-0080 §8): the query serializer (save path), the query loader/splitter
 * (load path), and variable resolution. Because the dependency direction is
 * core → shared and renderer → shared, the grammar lives here in the shared
 * layer and all three consumers import it — drift is impossible by construction.
 *
 * Grammar: `{{` + one-or-more non-brace characters + `}}`. Inner whitespace is
 * preserved verbatim (resolution trims it later). A maximal substring matching
 * this shape is a token; everything else — including empty `{{}}` and stray or
 * unbalanced braces — is an ordinary literal.
 */

/**
 * Returns a fresh global token regex on every call.
 *
 * A new instance avoids `lastIndex` statefulness when the regex is driven with
 * `.exec()` in a loop. The capture group `([^{}]+)` exposes the inner variable
 * name to resolution.
 */
export function createTokenRegex(): RegExp {
  return /\{\{([^{}]+)\}\}/g
}

/**
 * Calls `visit(start, end)` for each literal run `[start, end)` of `input` (the
 * text between tokens, possibly empty), in order, until `visit` returns `true`.
 */
function forEachLiteralRun(input: string, visit: (start: number, end: number) => boolean): void {
  const regex = createTokenRegex()
  let start = 0
  let match: RegExpExecArray | null
  while ((match = regex.exec(input)) !== null) {
    if (visit(start, match.index)) return
    start = match.index + match[0].length
  }
  visit(start, input.length)
}

/** First `char` in `input[from, end)`, or `-1`; never reads past `end`, so a scan stays linear. */
function indexInRun(input: string, char: string, from: number, end: number): number {
  for (let i = from; i < end; i++) if (input[i] === char) return i
  return -1
}

/**
 * The index of the first `char` that lies outside every `{{variable}}` token, or
 * `-1`. A `char` inside a token is part of the token's name, as the grammar
 * defines it, so a syntax cut (the first `=` of a query or form pair) must not
 * land there (ISS-0189).
 */
export function indexOutsideTokens(input: string, char: string): number {
  let found = -1
  forEachLiteralRun(input, (start, end) => {
    found = indexInRun(input, char, start, end)
    return found !== -1
  })
  return found
}

/**
 * Splits `input` on every `char` that lies outside a `{{variable}}` token, like
 * `String#split(char)` otherwise (empty pieces kept; joining the pieces with
 * `char` gives `input` back). The `&` cut of a query string or form body
 * (ISS-0189). One pass over the input.
 */
export function splitOutsideTokens(input: string, char: string): string[] {
  const pieces: string[] = []
  let pieceStart = 0
  forEachLiteralRun(input, (start, end) => {
    for (
      let i = indexInRun(input, char, start, end);
      i !== -1;
      i = indexInRun(input, char, i + 1, end)
    ) {
      pieces.push(input.slice(pieceStart, i))
      pieceStart = i + 1
    }
    return false
  })
  pieces.push(input.slice(pieceStart))
  return pieces
}

/** Outcome of {@link mapTokenLiteralsSafe}. */
export interface TokenMapResult {
  /** The mapped string. Literal segments whose transform threw are verbatim. */
  text: string
  /** True when at least one literal segment's transform threw. */
  failed: boolean
}

/**
 * Partitions `input` into literal and token segments using the token grammar,
 * applies `transform` to each literal segment, emits each token segment
 * verbatim, and concatenates the results in order.
 *
 * Drives both the save path (`transform = encodeURIComponent`) and the load
 * path (`transform = decodeURIComponent`): tokens are never encoded nor decoded,
 * so the set of substrings left untouched equals exactly the set resolution
 * recognizes as tokens.
 *
 * **Never throws, for any transform** (REQ-0113 §6.6). A literal segment whose
 * transform throws keeps its *original bytes* and the failure is reported via
 * `failed` — it is neither repaired, normalized, nor substituted. Containment
 * lives here, in the contract, rather than at each call site: the percent-decoder
 * is the only transform that throws today, but a guard at one call seam leaves
 * the class open (that is exactly how a malformed escape in a query parameter
 * name came to abort a whole parse, while a sibling seam handled it fine).
 *
 * Containment is **per literal segment**: healthy segments still transform, so
 * `text` can be partially transformed. A caller that must preserve the author's
 * bytes for the value as a whole falls back to its own raw input when `failed`
 * is set, not to `text` — see `splitUrlAndParams` in `query-string.ts`.
 */
export function mapTokenLiteralsSafe(
  input: string,
  transform: (literal: string) => string
): TokenMapResult {
  const regex = createTokenRegex()
  let result = ''
  let lastIndex = 0
  let failed = false
  let match: RegExpExecArray | null

  /** Transform one literal, or keep it verbatim and record the failure. */
  const mapLiteral = (literal: string): string => {
    try {
      return transform(literal)
    } catch {
      failed = true
      return literal
    }
  }

  while ((match = regex.exec(input)) !== null) {
    // Literal text before this token.
    if (match.index > lastIndex) {
      result += mapLiteral(input.slice(lastIndex, match.index))
    }
    // Token itself, verbatim.
    result += match[0]
    lastIndex = match.index + match[0].length
  }

  // Trailing literal after the last token (or the whole string if no token).
  if (lastIndex < input.length) {
    result += mapLiteral(input.slice(lastIndex))
  }

  return { text: result, failed }
}

/**
 * {@link mapTokenLiteralsSafe} for callers with no use for the failure signal —
 * the encode direction (`encodeURIComponent` never throws) and the surfaces that
 * only need containment. Never throws.
 */
export function mapTokenLiterals(input: string, transform: (literal: string) => string): string {
  return mapTokenLiteralsSafe(input, transform).text
}
