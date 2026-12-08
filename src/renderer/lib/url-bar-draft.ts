import { computeEditableUrl, computeFullUrl, splitUrlAndParams } from '@shared/lib/http-serializer'
import type { KeyValuePair } from '../../shared/types'

/**
 * The text the URL bar holds while it has focus, paired with the request URL and
 * params it was taken from or wrote. The bar keeps the typed text (not a rebuilt
 * one) so the caret does not jump, but only while the request is still the one
 * that text belongs to: `url` equal and `params` the **same array**. Any other
 * writer of the request (a reload from disk, Reload from the conflict banner, a
 * tab switch) puts new objects there, so the draft no longer applies and the bar
 * shows the request's own editing text (ISS-0182: a stale draft plus the next
 * keystroke wrote the old URL back over a reload).
 */
export interface UrlBarDraft {
  readonly text: string
  readonly url: string
  readonly params: KeyValuePair[]
}

/** The draft the bar starts from on focus or on the focus-URL shortcut. */
export function seedUrlBarDraft(url: string, params: KeyValuePair[]): UrlBarDraft {
  return { text: computeEditableUrl(url, params), url, params }
}

/**
 * The draft after the user typed `text`: its `url` and `params` are what the
 * request must take, and the caller writes those same objects to the request so
 * the draft keeps applying.
 */
export function editUrlBarDraft(text: string): UrlBarDraft {
  const { baseUrl, params } = splitUrlAndParams(text)
  return { text, url: baseUrl, params }
}

/**
 * What the URL bar shows: the display text when it is not being edited
 * (`draft` null), the draft while it still belongs to the request, and otherwise
 * the request's editing text.
 */
export function urlBarText(draft: UrlBarDraft | null, url: string, params: KeyValuePair[]): string {
  if (!draft) return computeFullUrl(url, params)
  if (draft.url === url && draft.params === params) return draft.text
  return computeEditableUrl(url, params)
}
