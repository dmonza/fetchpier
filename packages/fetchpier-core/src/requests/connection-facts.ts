// What one connection says about itself, read from the socket the transport
// opened. Observation only: nothing here writes to the socket or opens another
// one (the passive-findings zero-egress invariant).

import { X509Certificate, type KeyObject } from 'node:crypto'
import tls from 'node:tls'

/** The leaf certificate's validity and key, as presented on the connection. */
export interface CertificateFacts {
  validTo: Date
  /** `rsa` (RSA-PSS included), `dsa`, `ec`, `ed25519`, `ed448`, … */
  keyType: string
  /** Key size in bits; absent for key types where size is not meaningful (Ed25519). */
  bits?: number
}

/**
 * TLS facts of one connection. All-or-nothing: protocol, cipher and the leaf
 * certificate must all be readable, otherwise no TLS facts are reported and the
 * evaluation states "TLS details not available" rather than infer anything.
 */
export interface TlsFacts {
  /** `TLSv1.3`, `TLSv1.2`, `TLSv1.1`, `TLSv1`, `SSLv3`. */
  protocol: string
  /** IANA standard name when the runtime reports one, else its own name. */
  cipher: string
  authorized: boolean
  /** The authorization error code (`DEPTH_ZERO_SELF_SIGNED_CERT`, `CERT_HAS_EXPIRED`, …). */
  authorizationError?: string
  /**
   * Only when the runtime reported `CERT_HAS_EXPIRED`. The runtime reports a single
   * verification code: the validity check runs after chain building and
   * overwrites its error, and the hostname check is skipped whenever there is an
   * error. So for an expired leaf the other failures are hidden. These are the
   * codes of the two the leaf alone can show, in the runtime's order:
   * `DEPTH_ZERO_SELF_SIGNED_CERT` (self-signed and not one of the connection's
   * trust anchors) and the hostname check's code (`ERR_TLS_CERT_ALTNAME_INVALID`).
   * `[]` = both checked, neither failed. Absent = not checked (another code, the
   * host unknown, or a check that could not run), which proves nothing.
   * An expired leaf whose issuer the connection does not trust is not detected:
   * the chain is not re-verified.
   */
  maskedErrors?: string[]
  certificate: CertificateFacts
}

export interface ConnectionFacts {
  remoteAddress?: string
  /** Present only for a TLS connection whose facts were fully readable. */
  tls?: TlsFacts
}

/** Bits of the named curves a server certificate realistically uses. */
const CURVE_BITS: Readonly<Record<string, number>> = {
  prime192v1: 192,
  secp192r1: 192,
  secp224r1: 224,
  prime256v1: 256,
  secp256r1: 256,
  secp256k1: 256,
  secp384r1: 384,
  secp521r1: 521,
  brainpoolP256r1: 256,
  brainpoolP384r1: 384,
  brainpoolP512r1: 512
}

/** Key type and size of a public key. */
export function keyInfoOf(key: KeyObject): { keyType: string; bits?: number } {
  const raw = key.asymmetricKeyType ?? 'unknown'
  const keyType = raw === 'rsa-pss' ? 'rsa' : raw
  const details = key.asymmetricKeyDetails ?? {}
  if ((keyType === 'rsa' || keyType === 'dsa') && typeof details.modulusLength === 'number') {
    return { keyType, bits: details.modulusLength }
  }
  if (keyType === 'ec' && typeof details.namedCurve === 'string') {
    const bits = CURVE_BITS[details.namedCurve]
    return bits !== undefined ? { keyType, bits } : { keyType }
  }
  return { keyType }
}

/** What the transport knows about a connection that the socket may not say. */
export interface ConnectionContext {
  /** The host the connection was opened for (the origin's hostname). */
  host?: string
  /**
   * The CA certificates (PEM, possibly bundles, or DER) the connection was given;
   * absent when it used the runtime's default store.
   */
  trustAnchors?: readonly (Buffer | string)[]
}

interface TlsSocketLike {
  remoteAddress?: unknown
  servername?: unknown
  authorized?: unknown
  authorizationError?: unknown
  getProtocol?: () => unknown
  getCipher?: () => unknown
  getPeerCertificate?: (detailed?: boolean) => unknown
  isSessionReused?: () => unknown
}

function authorizationCode(value: unknown): string | undefined {
  if (typeof value === 'string' && value) return value
  if (value && typeof value === 'object') {
    const code = (value as { code?: unknown }).code
    if (typeof code === 'string' && code) return code
    const message = (value as { message?: unknown }).message
    if (typeof message === 'string' && message) return message
  }
  return undefined
}

const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----([A-Za-z0-9+/=\s]+?)-----END CERTIFICATE-----/g

/** DER encodings of every certificate in a CA entry (a PEM bundle, or DER). */
function derCertificates(entry: Buffer | string): Buffer[] {
  const text = typeof entry === 'string' ? entry : entry.toString('latin1')
  const blocks = [...text.matchAll(PEM_CERTIFICATE)].map((m) =>
    Buffer.from(m[1].replace(/\s+/g, ''), 'base64')
  )
  if (blocks.length > 0) return blocks
  return typeof entry === 'string' ? [] : [entry]
}

/** The store a connection given no `ca` trusts (bundled roots, extra and system CAs). */
function defaultTrustAnchors(): readonly string[] {
  const read = (tls as { getCACertificates?: (type?: string) => string[] }).getCACertificates
  return typeof read === 'function' ? read('default') : tls.rootCertificates
}

function isTrustAnchor(leaf: Buffer, anchors: readonly (Buffer | string)[]): boolean {
  return anchors.some((entry) => derCertificates(entry).some((der) => der.equals(leaf)))
}

/** Hostnames in URLs keep IPv6 brackets; the identity check wants the bare address. */
const bareHost = (host: string): string =>
  host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host

/** See {@link TlsFacts.maskedErrors}. Undefined when the host is unknown. */
function maskedErrorsOf(
  x509: X509Certificate,
  socket: TlsSocketLike,
  context: ConnectionContext
): string[] | undefined {
  // The name the runtime itself checks: the one sent as SNI, else the host.
  const sni = typeof socket.servername === 'string' ? socket.servername : ''
  const host = sni || bareHost(context.host ?? '')
  if (!host) return undefined
  const errors: string[] = []
  // Names and signature only: `checkIssued` would also demand `keyCertSign`,
  // which a self-signed server leaf usually lacks.
  const selfSigned = x509.issuer === x509.subject && x509.verify(x509.publicKey)
  if (selfSigned && !isTrustAnchor(x509.raw, context.trustAnchors ?? defaultTrustAnchors())) {
    errors.push('DEPTH_ZERO_SELF_SIGNED_CERT')
  }
  const identity = tls.checkServerIdentity(
    host,
    x509.toLegacyObject() as unknown as tls.PeerCertificate
  )
  if (identity) errors.push(authorizationCode(identity) ?? 'ERR_TLS_CERT_ALTNAME_INVALID')
  return errors
}

function readTls(socket: TlsSocketLike, context: ConnectionContext): TlsFacts | undefined {
  const protocol = socket.getProtocol?.()
  if (typeof protocol !== 'string' || !protocol) return undefined

  const cipherInfo = socket.getCipher?.() as { name?: unknown; standardName?: unknown } | undefined
  const cipher =
    typeof cipherInfo?.standardName === 'string' && cipherInfo.standardName
      ? cipherInfo.standardName
      : typeof cipherInfo?.name === 'string'
        ? cipherInfo.name
        : ''
  if (!cipher) return undefined

  // The leaf only: the chain is not needed, and a resumed session may report an
  // empty object — no certificate facts means no TLS facts.
  const peer = socket.getPeerCertificate?.(false) as { raw?: unknown } | undefined
  if (!peer || !Buffer.isBuffer(peer.raw) || peer.raw.length === 0) return undefined
  const x509 = new X509Certificate(peer.raw)
  const validTo = new Date(x509.validTo)
  if (Number.isNaN(validTo.getTime())) return undefined

  const authorized = socket.authorized === true
  const error = authorized ? undefined : authorizationCode(socket.authorizationError)
  let masked: string[] | undefined
  if (error === 'CERT_HAS_EXPIRED') {
    try {
      masked = maskedErrorsOf(x509, socket, context)
    } catch {
      // A check that cannot run proves nothing: leave it unreported.
    }
  }
  return {
    protocol,
    cipher,
    authorized,
    ...(error ? { authorizationError: error } : {}),
    ...(masked ? { maskedErrors: masked } : {}),
    certificate: { validTo, ...keyInfoOf(x509.publicKey) }
  }
}

/**
 * Facts of the connection behind `socket`. Never throws: anything that cannot be
 * read is simply not reported (a socket that went away, a certificate the runtime
 * cannot parse), which the evaluation turns into "not available".
 */
export function connectionFactsOf(
  socket: unknown,
  context: ConnectionContext = {}
): ConnectionFacts {
  if (!socket || typeof socket !== 'object') return {}
  const s = socket as TlsSocketLike
  const facts: ConnectionFacts = {}
  try {
    if (typeof s.remoteAddress === 'string' && s.remoteAddress)
      facts.remoteAddress = s.remoteAddress
  } catch {
    // An accessor on a destroyed socket: no address.
  }
  if (typeof s.getProtocol === 'function') {
    try {
      const tlsFacts = readTls(s, context)
      if (tlsFacts) facts.tls = tlsFacts
    } catch {
      // Unreadable TLS facts are reported as unavailable, never guessed.
    }
  }
  return facts
}

/** Whether the socket says it resumed an earlier TLS session; anything else is "no". */
function sessionReused(socket: unknown): boolean {
  if (!socket || typeof socket !== 'object') return false
  try {
    const reused = (socket as TlsSocketLike).isSessionReused
    return typeof reused === 'function' && reused.call(socket) === true
  } catch {
    return false
  }
}

/**
 * The facts an origin keeps after `socket` connected to it, given what the same
 * send `previous`ly stored for that origin. The last connection wins, with one
 * exception: a connection that resumed a TLS session reports no peer
 * certificate, so it has no TLS facts of its own; when the socket says it
 * resumed and the stored facts have TLS (the full handshake of that session,
 * the only one whose ticket this send's connector holds), those are kept and
 * only the remote address is the new connection's. A connection whose TLS facts
 * are unreadable for any other reason still reports none.
 */
export function observeConnection(
  previous: ConnectionFacts | undefined,
  socket: unknown,
  context: ConnectionContext = {}
): ConnectionFacts {
  const facts = connectionFactsOf(socket, context)
  if (facts.tls || !previous?.tls || !sessionReused(socket)) return facts
  return { ...facts, tls: previous.tls }
}
