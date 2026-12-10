import type { HeaderEntry, HeaderNotSentReason } from '@shared/types'

/**
 * Hand-written headers the transport owns (ISS-0023). undici refuses
 * `Transfer-Encoding`, `Keep-Alive`, `Upgrade` and `Expect` outright, and fails
 * the write when a `Content-Length` disagrees with the body or is repeated — so
 * any of them in a request made every send fail before a byte left. The
 * transport frames the body and manages the connection itself; the `100-continue`
 * handshake is not performed (undici implements it only over HTTP/2, which is
 * negotiated after the headers are prepared), so `Expect` is never sent.
 */
const MANAGED: ReadonlyMap<string, HeaderNotSentReason> = new Map([
  ['transfer-encoding', 'TRANSPORT_MANAGED'],
  ['keep-alive', 'TRANSPORT_MANAGED'],
  ['upgrade', 'TRANSPORT_MANAGED'],
  ['expect', 'EXPECT_UNSUPPORTED']
])

/** A header left off the wire: the name as first written, never its value. */
export interface DroppedHeader {
  name: string
  reason: HeaderNotSentReason
}

/**
 * The headers that may go on the wire for a body of `bodyLength` bytes, and the
 * ones left off (one entry per distinct name, case-insensitive). A
 * `Content-Length` is kept only when it is the single one and equals the body
 * length — exactly what the transport would send; otherwise every one is
 * dropped and the transport computes it. Every other header passes through.
 */
export function normalizeWireHeaderList(
  list: HeaderEntry[],
  bodyLength: number
): { headers: HeaderEntry[]; dropped: DroppedHeader[] } {
  const lengths = list.filter((h) => h.name.toLowerCase() === 'content-length')
  const lengthIsStale =
    lengths.length > 1 || (lengths.length === 1 && lengths[0]!.value !== String(bodyLength))

  const dropped: DroppedHeader[] = []
  const seen = new Set<string>()
  const headers = list.filter((h) => {
    const lower = h.name.toLowerCase()
    const reason =
      MANAGED.get(lower) ??
      (lower === 'content-length' && lengthIsStale ? ('LENGTH_MISMATCH' as const) : undefined)
    if (!reason) return true
    if (!seen.has(lower)) {
      seen.add(lower)
      dropped.push({ name: h.name, reason })
    }
    return false
  })
  return { headers: dropped.length > 0 ? headers : list, dropped }
}

/** {@link normalizeWireHeaderList} for the legacy record shape. */
export function normalizeWireHeaderRecord(
  record: Record<string, string>,
  bodyLength: number
): { headers: Record<string, string>; dropped: DroppedHeader[] } {
  const entries = Object.entries(record).map(([name, value]) => ({ name, value }))
  const { headers, dropped } = normalizeWireHeaderList(entries, bodyLength)
  if (dropped.length === 0) return { headers: record, dropped }
  return { headers: Object.fromEntries(headers.map((h) => [h.name, h.value])), dropped }
}
