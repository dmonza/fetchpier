import type { ParsedHttpFile, Tab } from '../../shared/types'
import { mapHttpRequestToEditorState } from '../components/request/request-loader'

export type LoadedTabFields = Pick<
  Tab,
  | 'request'
  | 'requestId'
  | 'requestIdSource'
  | 'tail'
  | 'multiRequest'
  | 'normalizedOnLoad'
  | 'loadWarnings'
  | 'unreadableOnLoad'
  | 'readErrorOnLoad'
>

/**
 * The tab fields a load sets from a parsed `.http` file — shared by every site
 * that (re)loads a file into an open tab: first open, reload from disk, and an
 * external change. The editor edits the first request, so only that request's
 * load warnings and normalization mark apply; the tail is re-emitted verbatim.
 * A load that yields a request clears the unreadable and read-error marks. `null` when the file
 * holds no request.
 */
export function loadedTabFields(
  parsed: ParsedHttpFile,
  currentRequestId: string
): LoadedTabFields | null {
  const first = parsed.requests[0]
  if (!first) return null
  return {
    request: mapHttpRequestToEditorState(first),
    requestId: parsed.requestId ?? currentRequestId,
    requestIdSource: parsed.requestId ? 'file' : 'generated',
    tail: parsed.tail,
    // A tail alone is not a second request: a bare `###` may close the file.
    multiRequest: parsed.requests.length > 1,
    normalizedOnLoad: first.normalizedOnLoad,
    loadWarnings: first.loadWarnings,
    unreadableOnLoad: false,
    readErrorOnLoad: false
  }
}

/**
 * The file has content but no request the editor can read (`Tab.unreadableOnLoad`).
 * A blank file is not: it holds nothing a save could destroy.
 */
export function isUnreadableFile(parsed: ParsedHttpFile): boolean {
  return parsed.requests.length === 0 && parsed.blank !== true
}
