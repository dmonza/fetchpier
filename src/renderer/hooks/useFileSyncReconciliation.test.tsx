// The external content-change path of open-tab file reconciliation, through the
// hook and the real request store, with the watcher and the parser mocked.
// ISS-0185: a rewrite whose content holds no readable request reaches the tab.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  DEFAULT_REQUEST_STATE,
  type HttpRequest,
  type ParsedHttpFile,
  type Tab
} from '../../shared/types'

// React 19 requires this flag for act(...) to flush updates.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

import { useRequestStore } from '../stores/request'
import { loadedTabFields } from '../lib/loaded-tab'
import { cleanHashOf, computeTabDirty } from '../lib/tab-dirty'
import { useFileSyncReconciliation } from './useFileSyncReconciliation'

const PATH = '/ws/requests/users.http'
const FILE_ID = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b'

const request = (url: string): HttpRequest => ({ method: 'GET', url, headers: {} })
const readable = (url: string): ParsedHttpFile => ({
  requests: [request(url)],
  variablesUsed: [],
  requestId: FILE_ID
})
/** Content another tool left with no request the editor can read. */
const unreadable: ParsedHttpFile = { requests: [], variablesUsed: [] }
const blank: ParsedHttpFile = { requests: [], variablesUsed: [], blank: true }

/** A tab loaded from `users.http`, optionally edited since. */
function loadedTab(edited: boolean): Tab {
  const loaded = loadedTabFields(readable('https://api.example.com/users'), 't1')!
  return {
    id: 't1',
    title: 'users',
    filePath: PATH,
    isDirty: edited,
    response: null,
    isLoading: false,
    error: null,
    mode: 'permanent',
    ...loaded,
    request: edited
      ? { ...loaded.request, url: 'https://api.example.com/users/edited' }
      : loaded.request,
    cleanHash: cleanHashOf(loaded)
  }
}

/** A file-backed tab never activated: no baseline, nothing loaded. */
function lazyTab(): Tab {
  return {
    id: 't1',
    title: 'users',
    filePath: PATH,
    isDirty: false,
    response: null,
    isLoading: false,
    error: null,
    mode: 'permanent',
    request: { ...DEFAULT_REQUEST_STATE },
    requestId: 't1'
  }
}

let fileChanged: ((filePath: string) => void) | null = null
const parseFile = vi.fn<(path: string) => Promise<ParsedHttpFile>>()
let root: Root | null = null
let container: HTMLDivElement | null = null

function Host(): null {
  useFileSyncReconciliation()
  return null
}

beforeEach(() => {
  fileChanged = null
  parseFile.mockReset()
  ;(window as unknown as { api: unknown }).api = {
    filesystem: {
      onChange: vi.fn(() => () => {}),
      onFileChanged: vi.fn((cb: (filePath: string) => void) => {
        fileChanged = cb
        return () => {}
      })
    },
    request: { parseFile }
  }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(<Host />))
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  container?.remove()
  root = null
  container = null
  useRequestStore.setState({ tabs: [], activeTabId: null, mruIds: [] })
})

/** Another tool rewrote the file: the watcher signals it and the parse settles. */
async function externalRewrite(parsed: ParsedHttpFile): Promise<void> {
  parseFile.mockResolvedValue(parsed)
  await act(async () => {
    fileChanged!(PATH)
    await new Promise((r) => setTimeout(r, 0))
  })
}

function tab(): Tab {
  return useRequestStore.getState().tabs[0]!
}

describe('useFileSyncReconciliation — an external rewrite with no readable request (ISS-0185)', () => {
  it('flags a conflict on a modified tab and keeps its edits, so a save is refused', async () => {
    const before = loadedTab(true)
    useRequestStore.setState({ tabs: [before], activeTabId: 't1', mruIds: ['t1'] })

    await externalRewrite(unreadable)

    expect(parseFile).toHaveBeenCalledWith(PATH)
    expect(tab().conflict).toBe(true)
    expect(tab().request.url).toBe('https://api.example.com/users/edited')
    expect(tab().cleanHash).toBe(before.cleanHash)
    expect(tab().unreadableOnLoad).toBeFalsy()
  })

  it('leaves a clean tab as a first open of that file would: flagged, default request, no baseline', async () => {
    useRequestStore.setState({ tabs: [loadedTab(false)], activeTabId: 't1', mruIds: ['t1'] })

    await externalRewrite(unreadable)

    expect(tab().unreadableOnLoad).toBe(true)
    expect(tab().conflict).toBeFalsy()
    expect(tab().request.url).toBe(DEFAULT_REQUEST_STATE.url)
    expect(tab().cleanHash).toBeUndefined()
    expect(computeTabDirty(tab())).toBe(false)
  })

  it('leaves a modified tab untouched when the file is rewritten blank', async () => {
    const before = loadedTab(true)
    useRequestStore.setState({ tabs: [before], activeTabId: 't1', mruIds: ['t1'] })

    await externalRewrite(blank)

    expect(tab().conflict).toBeFalsy()
    expect(tab().unreadableOnLoad).toBeFalsy()
    expect(tab().request.url).toBe('https://api.example.com/users/edited')
  })

  it('leaves a lazy tab untouched (it parses fresh on activation)', async () => {
    useRequestStore.setState({ tabs: [lazyTab()], activeTabId: 't1', mruIds: ['t1'] })

    await externalRewrite(unreadable)

    expect(tab().conflict).toBeFalsy()
    expect(tab().unreadableOnLoad).toBeFalsy()
    expect(tab().cleanHash).toBeUndefined()
  })
})

describe('useFileSyncReconciliation — a tab whose file could not be read on first open (ISS-0186)', () => {
  /** What a rejected first-open read leaves: flagged, default request, no baseline, then edited. */
  function readFailedTab(): Tab {
    return {
      ...lazyTab(),
      request: { ...DEFAULT_REQUEST_STATE, url: 'https://api.example.com/typed' },
      isDirty: true,
      unreadableOnLoad: true,
      readErrorOnLoad: true
    }
  }

  it('loads the file once a change makes it readable, and clears both flags', async () => {
    useRequestStore.setState({ tabs: [readFailedTab()], activeTabId: 't1', mruIds: ['t1'] })

    await externalRewrite(readable('https://api.example.com/accounts'))

    expect(tab().request.url).toBe('https://api.example.com/accounts')
    expect(tab().unreadableOnLoad).toBe(false)
    expect(tab().readErrorOnLoad).toBe(false)
    expect(tab().cleanHash).toBeDefined()
    expect(computeTabDirty(tab())).toBe(false)
  })

  it('switches to the no-request notice when the file reads with no request, keeping the edits', async () => {
    useRequestStore.setState({ tabs: [readFailedTab()], activeTabId: 't1', mruIds: ['t1'] })

    await externalRewrite(unreadable)

    expect(tab().unreadableOnLoad).toBe(true)
    expect(tab().readErrorOnLoad).toBe(false)
    expect(tab().request.url).toBe('https://api.example.com/typed')
    expect(tab().cleanHash).toBeUndefined()
  })

  it('keeps the read-error notice when the file changes to blank', async () => {
    useRequestStore.setState({ tabs: [readFailedTab()], activeTabId: 't1', mruIds: ['t1'] })

    await externalRewrite(blank)

    expect(tab().unreadableOnLoad).toBe(true)
    expect(tab().readErrorOnLoad).toBe(true)
  })
})

describe('useFileSyncReconciliation — a readable external rewrite', () => {
  it('still reloads a clean tab to the new content', async () => {
    useRequestStore.setState({ tabs: [loadedTab(false)], activeTabId: 't1', mruIds: ['t1'] })

    await externalRewrite(readable('https://api.example.com/accounts'))

    expect(tab().request.url).toBe('https://api.example.com/accounts')
    expect(tab().conflict).toBe(false)
    expect(computeTabDirty(tab())).toBe(false)
  })

  it('still flags a conflict on a modified tab', async () => {
    useRequestStore.setState({ tabs: [loadedTab(true)], activeTabId: 't1', mruIds: ['t1'] })

    await externalRewrite(readable('https://api.example.com/accounts'))

    expect(tab().conflict).toBe(true)
    expect(tab().request.url).toBe('https://api.example.com/users/edited')
  })
})
