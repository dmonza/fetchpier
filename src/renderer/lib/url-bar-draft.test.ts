import { describe, expect, it } from 'vitest'
import { computeEditableUrl, splitUrlAndParams } from '@shared/lib/http-serializer'
import { editUrlBarDraft, seedUrlBarDraft, urlBarText } from './url-bar-draft'
import type { KeyValuePair } from '../../shared/types'

const param = (key: string, value: string): KeyValuePair => ({
  id: `p-${key}`,
  key,
  value,
  enabled: true
})

describe('urlBarText', () => {
  it('shows the display text when the bar is not being edited', () => {
    const params = [param('q', '100%')]
    expect(urlBarText(null, 'https://example.com/a', params)).toBe('https://example.com/a?q=100%')
  })

  it('seeds the editing text from the request on focus', () => {
    const params = [param('q', '100%')]
    const draft = seedUrlBarDraft('https://example.com/a', params)
    expect(urlBarText(draft, 'https://example.com/a', params)).toBe(
      'https://example.com/a?q=100%25'
    )
  })

  it('keeps the typed text verbatim while the request is the one the typing wrote', () => {
    // A trailing `&` is not part of any rebuilt text: only the draft holds it.
    const draft = editUrlBarDraft('https://example.com/a?x=1&')
    expect(urlBarText(draft, draft.url, draft.params)).toBe('https://example.com/a?x=1&')
  })

  it('shows the reloaded request instead of a draft taken from the request it replaced', () => {
    // ISS-0182: the field holds the old URL while a load replaces the request.
    const draft = seedUrlBarDraft('https://example.com/a', [])
    const reloaded = splitUrlAndParams('https://example.com/b?k=v')
    expect(urlBarText(draft, reloaded.baseUrl, reloaded.params)).toBe('https://example.com/b?k=v')
  })

  it('drops the draft when only the URL changed under it', () => {
    const params = [param('k', 'v')]
    const draft = seedUrlBarDraft('https://example.com/a', params)
    expect(urlBarText(draft, 'https://example.com/b', params)).toBe('https://example.com/b?k=v')
  })

  it('drops the draft when a load gives back equal content in new objects', () => {
    // The typed text is not the canonical one; a load that replaces the request
    // with the same values still shows the request's own editing text.
    const draft = editUrlBarDraft('https://example.com/a?x=1&')
    const reloaded = splitUrlAndParams('https://example.com/a?x=1')
    expect(urlBarText(draft, reloaded.baseUrl, reloaded.params)).toBe(
      computeEditableUrl(reloaded.baseUrl, reloaded.params)
    )
  })

  it('makes the next keystroke after a reload edit the reloaded URL', () => {
    const draft = seedUrlBarDraft('https://example.com/a', [])
    const reloaded = splitUrlAndParams('https://example.com/b?k=v')
    const shown = urlBarText(draft, reloaded.baseUrl, reloaded.params)
    // The input's next change event carries the shown text plus the typed character.
    const next = editUrlBarDraft(`${shown}2`)
    expect(next.url).toBe('https://example.com/b')
    expect(next.params.map((p) => [p.key, p.value])).toEqual([['k', 'v2']])
    expect(urlBarText(next, next.url, next.params)).toBe('https://example.com/b?k=v2')
  })
})

describe('editUrlBarDraft', () => {
  it('splits the typed text into the URL and params the request takes', () => {
    const draft = editUrlBarDraft('https://example.com/a?x=1&y=2#frag')
    expect(draft.text).toBe('https://example.com/a?x=1&y=2#frag')
    expect(draft.url).toBe('https://example.com/a#frag')
    expect(draft.params.map((p) => [p.key, p.value])).toEqual([
      ['x', '1'],
      ['y', '2']
    ])
  })
})
