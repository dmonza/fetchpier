import { describe, expect, it } from 'vitest'
import { COOKIE_REJECTION_REASONS } from '@shared/types'
import { describeCookieRejection, describeWarning } from './run'

describe('describeCookieRejection', () => {
  const generic = describeCookieRejection('sid', 'example.test', 'REJECTED')

  // A reason the CLI has no sentence for falls back to the generic one, which
  // hides why the cookie was refused.
  it.each(COOKIE_REJECTION_REASONS.filter((r) => r !== 'REJECTED'))(
    'gives %s its own sentence naming the cookie and the host',
    (reason) => {
      const text = describeCookieRejection('sid', 'example.test', reason)
      expect(text).toContain('cookie "sid" from example.test')
      expect(text).not.toBe(generic)
    }
  )

  it('says a Secure cookie from a non-secure origin was refused for that reason', () => {
    expect(describeCookieRejection('sid', 'example.test', 'INSECURE_ORIGIN')).toBe(
      'cookie "sid" from example.test was rejected: it is marked Secure but arrived over an insecure connection.'
    )
  })
})

// ISS-0152: a same-tier tie and an unresolved passphrase are advisories about a
// certificate that was presented; only dropped material says the send went without it.
describe('describeWarning — TLS', () => {
  it('names the presented entry of a tie by position, scope and file', () => {
    const text = describeWarning('requests/a.http', {
      code: 'TLS_CLIENT_CERT_AMBIGUOUS',
      origin: 'api.example.com:443',
      scope: 'workspace',
      position: 2,
      count: 3,
      file: 'client-1f2e.pfx'
    })
    expect(text).toBe(
      'requests/a.http: TLS: 3 client certificates match api.example.com:443 equally in the ' +
        'workspace certificates; entry 2 of that list (client-1f2e.pfx) was presented.'
    )
  })

  it('omits the file when the entry has none and names the run scope', () => {
    const text = describeWarning('a.http', {
      code: 'TLS_CLIENT_CERT_AMBIGUOUS',
      origin: 'api.example.com:8443',
      scope: 'run',
      position: 1,
      count: 2
    })
    expect(text).toContain('the --tls-config certificates; entry 1 of that list was presented.')
  })

  it('says the certificate was presented with an unresolved passphrase', () => {
    const text = describeWarning('a.http', { code: 'TLS_PASSPHRASE_UNRESOLVED', names: ['p', 'q'] })
    expect(text).toBe(
      'a.http: TLS: the client certificate was presented with an unresolved passphrase: ' +
        '"p", "q" have no value in this environment.'
    )
    expect(
      describeWarning('a.http', { code: 'TLS_PASSPHRASE_UNRESOLVED', names: ['p'] })
    ).toContain('"p" has no value')
    expect(text).not.toContain('sent without it')
  })

  it('keeps "sent without it" for material that was dropped', () => {
    expect(
      describeWarning('a.http', { code: 'TLS_MATERIAL_UNAVAILABLE', reason: 'unreadable' })
    ).toBe('a.http: TLS: unreadable; the request was sent without it.')
  })
})
