import type { Tab } from '../../shared/types'
import { useRequestStore } from '../stores/request'
import { useUiStateStore } from '../stores/uiState'
import { isUnreadableFile, loadedTabFields } from './loaded-tab'

/**
 * The first open of a file-backed tab: read and parse its file, then load the
 * request into the tab and capture the clean baseline. Kept out of
 * `RequestEditor` (which calls it once per tab) so the path can be tested
 * without rendering the editor.
 */
export async function loadTabFromFile(
  tab: Pick<Tab, 'id' | 'filePath' | 'requestId'>
): Promise<void> {
  if (!tab.filePath) return
  const { updateTab, markClean } = useRequestStore.getState()
  let parsed
  try {
    parsed = await window.api.request.parseFile(tab.filePath)
  } catch (err) {
    console.error('[RequestEditor] Failed to read file:', err)
    // ISS-0186: the file could not be read (locked by another program,
    // permission denied, another I/O error). The tab holds none of its content,
    // so it is flagged as for a file with no readable request: a save is
    // refused, there is no baseline, and an external change that yields a
    // request loads it. `readErrorOnLoad` only picks the notice's copy.
    updateTab(tab.id, { unreadableOnLoad: true, readErrorOnLoad: true })
    return
  }
  // The request, the file's id (or the tab's own), the verbatim multi-request
  // tail a save re-emits byte-for-byte, and the reasons the load leaves the tab
  // modified: content a save normalizes away (stray line / relocated comment)
  // and load warnings (a directive a save drops or rewrites).
  const loaded = loadedTabFields(parsed, tab.requestId)
  if (!loaded) {
    // ISS-0053: the file has content but no request the editor can read. The
    // tab holds none of it, so mark it: a save is refused and a notice says
    // why. A blank file stays as before (nothing to overwrite).
    if (isUnreadableFile(parsed))
      updateTab(tab.id, { unreadableOnLoad: true, readErrorOnLoad: false })
    return
  }
  const tabUpdates: Parameters<typeof updateTab>[1] = { ...loaded }

  // Hydrate persisted UI state (active tab, response sub-tab, script phase) from
  // the on-disk map. Only apply fields that exist; missing ones leave the tab to
  // its current defaults.
  const uiState = useUiStateStore.getState().get(loaded.requestId)
  if (uiState) {
    if (uiState.activeReqTab !== undefined) tabUpdates.activeReqTab = uiState.activeReqTab
    if (uiState.activeResponseTab !== undefined)
      tabUpdates.activeResponseTab = uiState.activeResponseTab
    if (uiState.activeScriptPhase !== undefined)
      tabUpdates.activeScriptPhase = uiState.activeScriptPhase
  }

  // REQ-0095: write the loaded content, then capture it as the clean baseline.
  // markClean derives isDirty from the content — a freshly-loaded request is
  // clean, except REQ-0086 leaves it dirty when a query parameter failed to
  // decode (kept raw and flagged) so the user can fix-by-hand or save-to-drop;
  // the persistent advisory banner in the editor explains it.
  updateTab(tab.id, tabUpdates)
  markClean(tab.id)
}
