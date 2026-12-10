import { describe, expect, it } from 'vitest'
import { fill, RECOVERY_STRINGS, recoveryStrings } from './strings'

describe('settings-recovery strings', () => {
  it('has every text in both locales, none empty', () => {
    const en = RECOVERY_STRINGS.en
    const es = RECOVERY_STRINGS.es
    expect(Object.keys(es).sort()).toEqual(Object.keys(en).sort())
    for (const value of [...Object.values(en), ...Object.values(es)]) {
      expect(value.trim()).not.toBe('')
    }
  })

  it('keeps the same placeholders in both locales', () => {
    const placeholders = (t: string): string[] => (t.match(/\{\w+\}/g) ?? []).sort()
    for (const key of Object.keys(RECOVERY_STRINGS.en) as Array<keyof typeof RECOVERY_STRINGS.en>) {
      expect(placeholders(RECOVERY_STRINGS.es[key])).toEqual(placeholders(RECOVERY_STRINGS.en[key]))
    }
  })

  it.each([
    ['es', 'es'],
    ['es-AR', 'es'],
    ['ES', 'es'],
    ['en-US', 'en'],
    ['fr', 'en'],
    ['', 'en'],
    [null, 'en']
  ])('picks %s → %s', (locale, expected) => {
    expect(recoveryStrings(locale)).toBe(RECOVERY_STRINGS[expected as 'en' | 'es'])
  })

  it('fills placeholders and leaves unknown ones', () => {
    expect(fill('{code} at {path} {other}', { code: 'EBUSY', path: '/p' })).toBe(
      'EBUSY at /p {other}'
    )
  })
})
