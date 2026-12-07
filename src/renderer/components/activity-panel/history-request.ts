import type {
  BodyType,
  HistoryEntry,
  KeyValuePair,
  RawSubtype,
  RequestEditorState
} from '../../../shared/types'
import { splitFormBody, splitUrlAndParams } from '@shared/lib/query-string'

/**
 * Editor states rebuilt from an activity-log entry, for the history surfaces:
 * the read-only "Open" tab and "Repeat". Pure — no React, no store access.
 *
 * The entry's `request.url` is the recorded template URL (`# @path-raw`), query
 * included. It is split into base + parameters like any URL the editor opens,
 * so the Params grid shows them and a send assembles them as usual. A run
 * recorded before the query was kept carries only the base.
 */

/** The read-only tab's request: body mode inferred from the recorded `Content-Type`. */
export function historyViewRequest(entry: HistoryEntry): RequestEditorState {
  const { method, url, headers, body } = entry.request
  const { baseUrl, params } = splitUrlAndParams(url)

  const contentType =
    Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? ''
  const ct = contentType.toLowerCase()

  let bodyType: BodyType = 'none'
  let rawSubtype: RawSubtype = 'json'
  let resolvedBody = body ?? ''
  let formFields: KeyValuePair[] = []

  if (ct.includes('application/x-www-form-urlencoded')) {
    bodyType = 'x-www-form-urlencoded'
    if (entry.request.formFields?.length) {
      let fieldId = 0
      formFields = entry.request.formFields.map((f) => ({
        id: `f-${fieldId++}`,
        key: f.key,
        value: f.value,
        enabled: f.enabled ?? true
      }))
    } else if (body) {
      // The editor's own form decoder: a malformed escape keeps its raw text.
      formFields = splitFormBody(body)
    }
    resolvedBody = ''
  } else if (body) {
    bodyType = 'raw'
    if (ct.includes('application/json')) rawSubtype = 'json'
    else if (ct.includes('xml')) rawSubtype = 'xml'
    else if (ct.includes('javascript')) rawSubtype = 'javascript'
    else if (ct.includes('text/html') || ct.includes('application/html')) rawSubtype = 'html'
    else if (ct.includes('text/')) rawSubtype = 'text'
  }

  return {
    method,
    url: baseUrl,
    params,
    headers: headerRows(headers),
    bodyType,
    rawSubtype,
    body: resolvedBody,
    formFields,
    auth: { type: 'none' },
    preRequestScript: entry.request.preRequestScript ?? '',
    postResponseScript: entry.request.postResponseScript ?? '',
    settings: {}
  }
}

/** What a rebuilt Repeat request leaves out because the run file does not hold it. */
export type RepeatOmission = 'auth' | 'cookie' | 'body'

export interface HistoryRepeatRebuild {
  request: RequestEditorState
  /** Each omission once, in the order auth, cookie, body; empty when nothing was left out. */
  omitted: RepeatOmission[]
}

/**
 * The writer's redacted `Authorization` value (`history-format.ts`): the
 * scheme, if any, then `<redacted>` in place of the credential.
 */
const REDACTED_AUTHORIZATION = /^(?:\S+ )?<redacted>$/
/** The binary upload placeholder: `<bytes of <ref> — <size>>`. */
const BINARY_UPLOAD_PLACEHOLDER = /^<bytes of [^\n]* — [^\n]*>$/
/** The binary raw-body placeholder (`activity-log/binary.ts#binaryPlaceholder`). */
const BINARY_BODY_PLACEHOLDER = /^\[binary body, \d+ bytes, content-type: [^\n\]]*\]$/

/**
 * The editable request "Repeat" opens when the run's source request cannot be
 * opened (ISS-0078). The run file holds the wire request with the credential
 * redacted, the jar's `Cookie` mixed with any authored one, and placeholders
 * instead of file bytes: none of that is sent back. The redacted
 * `Authorization` and every `Cookie` header are dropped. A binary or multipart
 * body becomes no body, and its `Content-Type` is dropped with it. `omitted`
 * says what was left out, so the caller can warn.
 */
export function historyRepeatRebuild(entry: HistoryEntry): HistoryRepeatRebuild {
  const { method, url, headers, body } = entry.request
  const { baseUrl, params } = splitUrlAndParams(url)

  const contentType =
    Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? ''
  const trimmedBody = (body ?? '').trim()
  const placeholderBody =
    trimmedBody !== '' &&
    (/^multipart\//i.test(contentType.trim()) ||
      BINARY_UPLOAD_PLACEHOLDER.test(trimmedBody) ||
      BINARY_BODY_PLACEHOLDER.test(trimmedBody))

  let auth = false
  let cookie = false
  const kept: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase()
    if (name === 'authorization' && REDACTED_AUTHORIZATION.test(value.trim())) auth = true
    else if (name === 'cookie') cookie = true
    else if (!(placeholderBody && name === 'content-type')) kept[key] = value
  }

  const omitted: RepeatOmission[] = []
  if (auth) omitted.push('auth')
  if (cookie) omitted.push('cookie')
  if (placeholderBody) omitted.push('body')

  const sentBody = placeholderBody ? '' : (body ?? '')
  return {
    request: {
      method,
      url: baseUrl,
      params,
      headers: headerRows(kept),
      bodyType: sentBody ? 'raw' : 'none',
      rawSubtype: 'json',
      body: sentBody,
      formFields: [],
      auth: { type: 'none' },
      preRequestScript: entry.request.preRequestScript ?? '',
      postResponseScript: entry.request.postResponseScript ?? '',
      settings: {}
    },
    omitted
  }
}

/** The request of `historyRepeatRebuild`, without the omissions. */
export function historyRepeatRequest(entry: HistoryEntry): RequestEditorState {
  return historyRepeatRebuild(entry).request
}

function headerRows(headers: Record<string, string>): KeyValuePair[] {
  return Object.entries(headers).map(([key, value], i) => ({
    id: `h-${i}`,
    key,
    value,
    enabled: true
  }))
}
