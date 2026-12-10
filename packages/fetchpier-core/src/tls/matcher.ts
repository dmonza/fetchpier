import type { ClientCertEntry, TlsClientCertAmbiguousWarning, TlsScope } from '@shared/types'

/**
 * Where a candidate certificate comes from. `run` is material given for one
 * command-line run (`--tls-config`); it never reaches the desktop, which is why
 * it is not part of the shared {@link TlsScope}.
 */
export type CandidateScope = TlsScope | 'run'

/** Tie-break between scopes on the same specificity tier: lower wins. */
const SCOPE_RANK: Record<CandidateScope, number> = { run: 0, workspace: 1, app: 2 }

export interface ClientCertCandidate {
  entry: ClientCertEntry
  scope: CandidateScope
  /** Stable position in the originating scope's list — breaks ties at the lowest level. */
  index: number
}

export interface ClientCertMatch {
  selected: ClientCertEntry
  scope: CandidateScope
}

/**
 * Specificity tier for a candidate:
 *   3 = literal host + explicit port
 *   2 = literal host, any port
 *   1 = wildcard host + explicit port
 *   0 = wildcard host, any port
 */
function specificityTier(entry: ClientCertEntry): number {
  const isWildcard = entry.host.startsWith('*.')
  const hasPort = entry.port != null
  if (!isWildcard && hasPort) return 3
  if (!isWildcard && !hasPort) return 2
  if (isWildcard && hasPort) return 1
  return 0
}

function effectivePort(url: URL): number {
  if (url.port) return Number(url.port)
  if (url.protocol === 'https:') return 443
  if (url.protocol === 'http:') return 80
  return 0
}

/**
 * A client-certificate host pattern in the form WHATWG gives a request URL's
 * `hostname`, which is what the matcher compares it with: lower case, an IDN in
 * punycode, an IPv6 address bracketed and compressed (`::1` → `[::1]`), an IPv4
 * address in dotted-decimal. A `*.` wildcard keeps its prefix and normalizes the
 * suffix. Returns `null` for a pattern that is no host: empty, unparseable, or
 * carrying a port, a path, a query, a fragment or credentials.
 */
export function normalizeHostPattern(pattern: string): string | null {
  const trimmed = pattern.trim()
  const wildcard = trimmed.startsWith('*.')
  const body = wildcard ? trimmed.slice(2) : trimmed
  if (body === '' || /[\s/?#@\\]/.test(body)) return null
  let host = body
  if (host.startsWith('[')) {
    // An IP literal ends at its bracket: nothing (a port) may follow it.
    if (!host.endsWith(']')) return null
  } else if (host.includes(':')) {
    host = `[${host}]` // a bare IPv6 address; a `host:port` fails to parse here
  }
  // A wildcard names DNS labels, never an IP literal.
  if (wildcard && host.startsWith('[')) return null
  let parsed: URL
  try {
    parsed = new URL(`https://${host}`)
  } catch {
    return null
  }
  if (parsed.hostname === '' || parsed.port !== '') return null
  return wildcard ? `*.${parsed.hostname}` : parsed.hostname
}

function hostMatches(rawPattern: string, host: string): boolean {
  const pattern = normalizeHostPattern(rawPattern)
  if (pattern === null) return false
  const lowerPattern = pattern.toLowerCase()
  const lowerHost = host.toLowerCase()
  if (lowerPattern === lowerHost) return true
  if (lowerPattern.startsWith('*.')) {
    const suffix = lowerPattern.slice(2)
    if (!lowerHost.endsWith('.' + suffix)) return false
    const prefix = lowerHost.slice(0, lowerHost.length - suffix.length - 1)
    // Single-label wildcard (Postman semantics): the prefix may not contain a dot.
    return prefix.length > 0 && !prefix.includes('.')
  }
  return false
}

function portMatches(entry: ClientCertEntry, requestPort: number): boolean {
  if (entry.port == null) return true
  return entry.port === requestPort
}

/**
 * Find the single best client certificate for an outgoing request URL among
 * the candidates supplied. Disabled candidates are skipped. See REQ-0053 §5.
 *
 * @returns the winning candidate or `null` if nothing matched.
 */
export function matchClientCertificate(
  url: URL,
  candidates: ClientCertCandidate[],
  /**
   * Receives the same-tier ambiguity advisory (the matcher never writes to the
   * console). It describes the entry that wins; whether that entry is actually
   * presented is up to the caller, which reports it only then.
   */
  onWarning?: (advisory: TlsClientCertAmbiguousWarning) => void
): ClientCertMatch | null {
  const host = url.hostname
  const port = effectivePort(url)

  const matching = candidates.filter(
    (c) => !c.entry.disabled && hostMatches(c.entry.host, host) && portMatches(c.entry, port)
  )

  if (matching.length === 0) return null

  matching.sort((a, b) => {
    const tierDiff = specificityTier(b.entry) - specificityTier(a.entry)
    if (tierDiff !== 0) return tierDiff
    // At the same tier: a run certificate (named explicitly for this run) beats
    // the workspace's, which beats app-global.
    if (a.scope !== b.scope) return SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope]
    return a.index - b.index
  })

  const winner = matching[0]
  // Surface ambiguity (same tier, same scope) so the user can clean up duplicate metadata.
  const winnerTier = specificityTier(winner.entry)
  const count = matching.filter(
    (c) => c.scope === winner.scope && specificityTier(c.entry) === winnerTier
  ).length
  if (count > 1) {
    const file = winner.entry.type === 'pfx' ? winner.entry.pfxFile : winner.entry.certFile
    onWarning?.({
      code: 'TLS_CLIENT_CERT_AMBIGUOUS',
      origin: `${host}:${port}`,
      scope: winner.scope,
      // The entry's row in its scope's list (disabled rows included), not its host:
      // every tied entry shares the host.
      position: winner.index + 1,
      count,
      ...(file ? { file } : {})
    })
  }

  return { selected: winner.entry, scope: winner.scope }
}
