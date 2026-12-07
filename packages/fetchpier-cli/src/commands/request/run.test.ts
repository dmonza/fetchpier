import { describe, expect, it } from 'vitest'
import { COOKIE_REJECTION_REASONS } from '@shared/types'
import { describeCookieRejection } from './run'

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
