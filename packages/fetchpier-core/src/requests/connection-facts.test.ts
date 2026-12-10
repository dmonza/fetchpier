import { beforeAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { X509Certificate, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { generateCACertificate } from 'mockttp'
import { connectionFactsOf, keyInfoOf, observeConnection } from './connection-facts'

let leafDer: Buffer
let leafValidTo: Date

beforeAll(async () => {
  const { cert } = await generateCACertificate({ subject: { commonName: 'localhost' } })
  const x509 = new X509Certificate(cert)
  leafDer = x509.raw
  leafValidTo = new Date(x509.validTo)
}, 60_000)

/** A stand-in for the transport's TLS socket, exposing what the runtime reports. */
function tlsSocket(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    remoteAddress: '127.0.0.1',
    authorized: true,
    authorizationError: null,
    getProtocol: () => 'TLSv1.3',
    getCipher: () => ({ name: 'TLS_AES_256_GCM_SHA384', standardName: 'TLS_AES_256_GCM_SHA384' }),
    getPeerCertificate: () => ({ raw: leafDer }),
    ...over
  }
}

/** Test-only key and certificate material (`test/fixtures/tls/generate.sh`). */
const fixture = (name: string): string =>
  readFileSync(
    fileURLToPath(new URL(`../../../../test/fixtures/tls/${name}`, import.meta.url)),
    'utf8'
  )

describe('keyInfoOf', () => {
  it.each([
    [1024, { keyType: 'rsa', bits: 1024 }],
    [2048, { keyType: 'rsa', bits: 2048 }]
  ] as const)('reads an RSA key of %i bits', (modulusLength, expected) => {
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength })
    expect(keyInfoOf(publicKey)).toEqual(expected)
  })

  // A fixed key: generating DSA parameters takes a time that grows with machine load
  // and reached the test timeout under a full run (ISS-0193).
  it('reads a DSA key (2048-bit p, 224-bit q) as 2048 bits', () => {
    const publicKey = createPublicKey(fixture('dsa-2048-224-public.pem'))
    expect(publicKey.asymmetricKeyDetails).toMatchObject({ divisorLength: 224 })
    expect(keyInfoOf(publicKey)).toEqual({ keyType: 'dsa', bits: 2048 })
  })

  it.each([
    ['prime256v1', 256],
    ['secp384r1', 384],
    ['secp224r1', 224]
  ])('reads an EC key on %s as %i bits', (namedCurve, bits) => {
    const { publicKey } = generateKeyPairSync('ec', { namedCurve })
    expect(keyInfoOf(publicKey)).toEqual({ keyType: 'ec', bits })
  })

  it('reads an Ed25519 key without a size (the weak-key rule never applies to it)', () => {
    const { publicKey } = generateKeyPairSync('ed25519')
    expect(keyInfoOf(publicKey)).toEqual({ keyType: 'ed25519' })
  })

  it('reports RSA-PSS as rsa', () => {
    const { publicKey } = generateKeyPairSync('rsa-pss', { modulusLength: 2048 })
    expect(keyInfoOf(publicKey)).toEqual({ keyType: 'rsa', bits: 2048 })
  })
})

describe('connectionFactsOf', () => {
  it('reads protocol, cipher, verdict, leaf validity and key from a TLS socket', () => {
    const facts = connectionFactsOf(tlsSocket())
    expect(facts.remoteAddress).toBe('127.0.0.1')
    expect(facts.tls).toEqual({
      protocol: 'TLSv1.3',
      cipher: 'TLS_AES_256_GCM_SHA384',
      authorized: true,
      certificate: { validTo: leafValidTo, keyType: 'rsa', bits: 2048 }
    })
  })

  it('keeps the authorization error code, whether reported as a string or an error', () => {
    expect(
      connectionFactsOf(
        tlsSocket({ authorized: false, authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT' })
      ).tls?.authorizationError
    ).toBe('DEPTH_ZERO_SELF_SIGNED_CERT')
    const err = Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' })
    expect(
      connectionFactsOf(tlsSocket({ authorized: false, authorizationError: err })).tls
        ?.authorizationError
    ).toBe('CERT_HAS_EXPIRED')
  })

  it('falls back to the cipher name when no standard name is reported', () => {
    const facts = connectionFactsOf(tlsSocket({ getCipher: () => ({ name: 'AES128-SHA' }) }))
    expect(facts.tls?.cipher).toBe('AES128-SHA')
  })

  it.each([
    ['no protocol', { getProtocol: () => null }],
    ['no cipher', { getCipher: () => undefined }],
    ['no peer certificate (resumed session)', { getPeerCertificate: () => ({}) }],
    ['an unparseable certificate', { getPeerCertificate: () => ({ raw: Buffer.from('nope') }) }],
    [
      'a throwing accessor',
      {
        getProtocol: () => {
          throw new Error('socket gone')
        }
      }
    ]
  ])('reports no TLS facts at all for %s, never partial ones', (_label, over) => {
    const facts = connectionFactsOf(tlsSocket(over))
    expect(facts.tls).toBeUndefined()
    expect(facts.remoteAddress).toBe('127.0.0.1')
  })

  it('reads only the remote address of a plain socket', () => {
    expect(connectionFactsOf({ remoteAddress: '::1' })).toEqual({ remoteAddress: '::1' })
  })

  it('reports nothing for a socket with no address yet', () => {
    expect(connectionFactsOf({})).toEqual({})
  })
})

describe('observeConnection — what an origin keeps after another connection of the same send', () => {
  const resumedTls = (over: Record<string, unknown> = {}): Record<string, unknown> =>
    tlsSocket({
      remoteAddress: '::1',
      isSessionReused: () => true,
      getPeerCertificate: () => ({}),
      ...over
    })

  it('keeps the stored TLS facts and takes the new address when the session was resumed', () => {
    const stored = connectionFactsOf(
      tlsSocket({ authorized: false, authorizationError: 'CERT_HAS_EXPIRED' })
    )
    const next = observeConnection(stored, resumedTls())
    expect(next.remoteAddress).toBe('::1')
    expect(next.tls).toEqual(stored.tls)
  })

  it('does not inherit for a connection that did not resume, even when its facts are unreadable', () => {
    const stored = connectionFactsOf(tlsSocket())
    const next = observeConnection(stored, resumedTls({ isSessionReused: () => false }))
    expect(next).toEqual({ remoteAddress: '::1' })
  })

  it('does not inherit for a socket that cannot say whether it resumed', () => {
    const stored = connectionFactsOf(tlsSocket())
    expect(observeConnection(stored, resumedTls({ isSessionReused: undefined }))).toEqual({
      remoteAddress: '::1'
    })
    expect(
      observeConnection(
        stored,
        resumedTls({
          isSessionReused: () => {
            throw new Error('socket gone')
          }
        })
      )
    ).toEqual({ remoteAddress: '::1' })
  })

  it.each([
    ['nothing stored for the origin', undefined],
    ['stored facts without TLS', { remoteAddress: '127.0.0.1' }]
  ])('reports no TLS facts for a resumed connection with %s', (_label, stored) => {
    expect(observeConnection(stored, resumedTls())).toEqual({ remoteAddress: '::1' })
  })

  it('uses a resumed connection’s own TLS facts when they are readable', () => {
    const stored = connectionFactsOf(tlsSocket({ authorized: false, authorizationError: 'X' }))
    const next = observeConnection(
      stored,
      resumedTls({ getPeerCertificate: () => ({ raw: leafDer }) })
    )
    expect(next.tls?.authorized).toBe(true)
    expect(next.tls?.authorizationError).toBeUndefined()
  })

  it('lets a full handshake replace the stored facts (last connection wins)', () => {
    const stored = connectionFactsOf(tlsSocket({ authorized: false, authorizationError: 'X' }))
    const next = observeConnection(stored, tlsSocket({ remoteAddress: '::1' }))
    expect(next).toEqual(connectionFactsOf(tlsSocket({ remoteAddress: '::1' })))
  })
})

/** The certificates below are real and expired on purpose. */
describe('maskedErrors — what CERT_HAS_EXPIRED hides (ISS-0067)', () => {
  const caPem = fixture('ca.pem')
  const selfSignedPem = fixture('expired-self-signed.pem')
  const der = (pem: string): Buffer => new X509Certificate(pem).raw
  const expired = (pem: string, over: Record<string, unknown> = {}): Record<string, unknown> =>
    tlsSocket({
      authorized: false,
      authorizationError: 'CERT_HAS_EXPIRED',
      getPeerCertificate: () => ({ raw: der(pem) }),
      ...over
    })
  const masked = (
    socket: Record<string, unknown>,
    context?: Parameters<typeof connectionFactsOf>[1]
  ): string[] | undefined => connectionFactsOf(socket, context).tls?.maskedErrors

  it.each([
    [
      'a self-signed leaf that is not a trust anchor',
      selfSignedPem,
      'localhost',
      [caPem],
      ['DEPTH_ZERO_SELF_SIGNED_CERT']
    ],
    [
      'a self-signed leaf the connection trusts as a CA (PEM)',
      selfSignedPem,
      'localhost',
      [caPem, selfSignedPem],
      []
    ],
    [
      'a self-signed leaf the connection trusts as a CA (DER)',
      selfSignedPem,
      'localhost',
      [der(selfSignedPem)],
      []
    ],
    [
      'a self-signed leaf inside a PEM bundle',
      selfSignedPem,
      'localhost',
      [Buffer.from(caPem + selfSignedPem)],
      []
    ],
    [
      'a CA-issued leaf naming the host',
      fixture('expired-localhost.pem'),
      'localhost',
      [caPem],
      []
    ],
    [
      'a CA-issued leaf naming another host',
      fixture('expired-other-host.pem'),
      'localhost',
      [caPem],
      ['ERR_TLS_CERT_ALTNAME_INVALID']
    ],
    [
      'a self-signed leaf naming another host',
      selfSignedPem,
      'other.example',
      [],
      ['DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID']
    ],
    [
      'a leaf reached by IP address it does not name',
      fixture('expired-localhost.pem'),
      '[::1]',
      [caPem],
      ['ERR_TLS_CERT_ALTNAME_INVALID']
    ]
  ])('%s', (_label, pem, host, trustAnchors, expected) => {
    expect(masked(expired(pem), { host, trustAnchors })).toEqual(expected)
  })

  it('checks the name the connection sent (SNI) before the origin host', () => {
    const socket = expired(fixture('expired-localhost.pem'), { servername: 'other.example' })
    expect(masked(socket, { host: 'localhost', trustAnchors: [caPem] })).toEqual([
      'ERR_TLS_CERT_ALTNAME_INVALID'
    ])
  })

  it('without explicit anchors, a self-signed leaf is checked against the default store', () => {
    expect(masked(expired(selfSignedPem), { host: 'localhost' })).toEqual([
      'DEPTH_ZERO_SELF_SIGNED_CERT'
    ])
  })

  it('is not reported when the host is unknown: nothing proves the expiry is the only error', () => {
    expect(masked(expired(selfSignedPem))).toBeUndefined()
    expect(
      masked(expired(fixture('expired-localhost.pem')), { trustAnchors: [caPem] })
    ).toBeUndefined()
  })

  it.each([
    ['an authorized connection', { authorized: true, authorizationError: null }],
    ['another error code', { authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT' }]
  ])('is only computed for CERT_HAS_EXPIRED, not for %s', (_label, over) => {
    expect(masked(expired(selfSignedPem, over), { host: 'localhost' })).toBeUndefined()
  })

  it('reaches the stored facts through observeConnection', () => {
    const facts = observeConnection(undefined, expired(selfSignedPem), { host: 'localhost' })
    expect(facts.tls?.maskedErrors).toEqual(['DEPTH_ZERO_SELF_SIGNED_CERT'])
  })
})
