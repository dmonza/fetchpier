import { describe, expect, it } from 'vitest'
import { cookieErrorText } from './cookie-error'

const t = (key: string): string => `t:${key}`

describe('cookieErrorText (ENG-37)', () => {
  it('translates an unreadable jar, whatever wraps its token', () => {
    const err = new Error(
      "Error invoking remote method 'cookies:list': Error: COOKIE_JAR_UNREADABLE: /ws/cookies.json: bad json"
    )
    expect(cookieErrorText(err, t)).toBe('t:cookies.errors.jarUnreadable')
  })

  it('translates an edit into another cookie’s identity, whatever wraps its token (ISS-0041)', () => {
    const err = new Error(
      'Error invoking remote method \'cookies:update\': Error: COOKIE_IDENTITY_CONFLICT: another cookie named "token" already exists for domain "api.example.com" and path "/"'
    )
    expect(cookieErrorText(err, t)).toBe('t:cookies.errors.identityConflict')
  })

  it('translates a domain that is not a host, whatever wraps its token (ISS-0044)', () => {
    const err = new Error(
      'Error invoking remote method \'cookies:create\': Error: COOKIE_DOMAIN_INVALID: "localhost:3000" is not a cookie domain: use a host name or IP address, with no scheme, port or path'
    )
    expect(cookieErrorText(err, t)).toBe('t:cookies.errors.domainInvalid')
  })

  it('keeps the message of any other failure', () => {
    expect(cookieErrorText(new Error('disk full'), t)).toBe('disk full')
    expect(cookieErrorText('plain text', t)).toBe('plain text')
  })
})
