import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { DEFAULT_REQUEST_STATE, type ParsedHttpFile, type Tab } from '../../shared/types'

vi.mock('react-i18next', () => ({
  useTranslation: (): { t: (k: string) => string } => ({ t: (key) => key })
}))

// The modal asks for a workspace only for an untitled tab with none open.
vi.mock('../stores/workspaceRequired', () => ({
  withWorkspace: (fn: () => Promise<void>): Promise<void> => fn()
}))

import { useRequestStore } from '../stores/request'
import { guardDiscard, useUnsavedGuardStore } from '../stores/unsavedGuard'
import { UnsavedChangesModal } from '../components/layout/UnsavedChangesModal'
import { loadTabFromFile } from './load-tab-from-file'

const FILE = '/ws/requests/users.http'
const writeFile = vi.fn().mockResolvedValue(undefined)
const parseFile = vi.fn<(path: string) => Promise<ParsedHttpFile>>()
let root: Root | null = null
let container: HTMLDivElement | null = null

beforeEach(() => {
  writeFile.mockClear()
  parseFile.mockReset()
  ;(window as unknown as { api: unknown }).api = {
    request: { parseFile },
    filesystem: { writeFile, findAvailableUntitledPath: vi.fn() },
    window: { closeConfirmed: vi.fn().mockResolvedValue(undefined) }
  }
  useUnsavedGuardStore.getState().clear()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  container?.remove()
  root = null
  container = null
  useRequestStore.setState({ tabs: [], activeTabId: null, mruIds: [] })
  vi.restoreAllMocks()
})

/** A file-backed tab as `openTab` leaves it before its file is read. */
function unloadedTab(): Tab {
  return {
    id: 't1',
    title: 'users',
    filePath: FILE,
    request: { ...DEFAULT_REQUEST_STATE },
    requestId: 'session-random-id',
    isDirty: false,
    response: null,
    isLoading: false,
    error: null,
    mode: 'permanent'
  }
}

function seed(): Tab {
  const tab = unloadedTab()
  useRequestStore.setState({ tabs: [tab], activeTabId: tab.id, mruIds: [tab.id] })
  return tab
}

const liveTab = (): Tab => useRequestStore.getState().tabs[0]

/** Close the window: the unsaved-edit guard, and its modal's Save if it prompts. */
async function closeWithGuard(): Promise<ReturnType<typeof vi.fn>> {
  const proceed = vi.fn().mockResolvedValue(undefined)
  await guardDiscard(useRequestStore.getState().tabs, proceed)
  const pending = useUnsavedGuardStore.getState().pending
  if (pending) {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() =>
      root!.render(
        <UnsavedChangesModal
          tabs={pending.tabs}
          workspacePath="/ws"
          onProceed={pending.onProceed}
          onClose={() => useUnsavedGuardStore.getState().clear()}
        />
      )
    )
    const save = [...document.body.querySelectorAll('button')].find(
      (b) => b.textContent === 'closeGuard.saveAndClose'
    )!
    await act(async () => save.click())
  }
  return proceed
}

describe('First open of a file-backed tab (loadTabFromFile)', () => {
  it('ISS-0186: a read that fails flags the tab, and neither the guard nor the modal writes it', async () => {
    const tab = seed()
    parseFile.mockRejectedValue(
      new Error("EACCES: permission denied, open '/ws/requests/users.http'")
    )

    await loadTabFromFile(tab)

    expect(parseFile).toHaveBeenCalledWith(FILE)
    expect(liveTab().unreadableOnLoad).toBe(true)
    expect(liveTab().readErrorOnLoad).toBe(true)
    expect(liveTab().cleanHash).toBeUndefined()
    expect(liveTab().request).toEqual(DEFAULT_REQUEST_STATE)

    // The user types into the tab, then closes the window.
    useRequestStore.getState().updateRequest('t1', { url: 'https://api.example.com/edited' })
    const proceed = await closeWithGuard()

    expect(writeFile).not.toHaveBeenCalled()
    expect(proceed).toHaveBeenCalledTimes(1)
  })

  it('ISS-0186: the modal skips a read-failed tab even when it is handed one', async () => {
    const tab = seed()
    parseFile.mockRejectedValue(new Error('EBUSY: resource busy or locked'))
    await loadTabFromFile(tab)
    useRequestStore.getState().updateRequest('t1', { url: 'https://api.example.com/edited' })

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    const onProceed = vi.fn().mockResolvedValue(undefined)
    act(() =>
      root!.render(
        <UnsavedChangesModal
          tabs={[liveTab()]}
          workspacePath="/ws"
          onProceed={onProceed}
          onClose={() => {}}
        />
      )
    )
    const save = [...document.body.querySelectorAll('button')].find(
      (b) => b.textContent === 'closeGuard.saveAndClose'
    )!
    await act(async () => save.click())

    expect(writeFile).not.toHaveBeenCalled()
    expect(onProceed).toHaveBeenCalledTimes(1)
  })

  it('loads a file with a request clean, with the file id and no flag', async () => {
    const tab = seed()
    parseFile.mockResolvedValue({
      requestId: '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b',
      requests: [
        {
          method: 'GET',
          url: 'https://api.example.com/users',
          headers: {},
          body: undefined,
          variables: []
        }
      ],
      variablesUsed: []
    } as unknown as ParsedHttpFile)

    await loadTabFromFile(tab)

    expect(liveTab().request.url).toBe('https://api.example.com/users')
    expect(liveTab().requestId).toBe('3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b')
    expect(liveTab().cleanHash).toBeDefined()
    expect(liveTab().isDirty).toBe(false)
    expect(liveTab().unreadableOnLoad).toBe(false)
    expect(liveTab().readErrorOnLoad).toBe(false)
  })

  it('flags a file with content but no request as unreadable, not as a read error', async () => {
    const tab = seed()
    parseFile.mockResolvedValue({ requests: [], variablesUsed: [] })

    await loadTabFromFile(tab)

    expect(liveTab().unreadableOnLoad).toBe(true)
    expect(liveTab().readErrorOnLoad).toBe(false)
    expect(liveTab().cleanHash).toBeUndefined()
  })

  it('leaves a blank file as a default request with no flag', async () => {
    const tab = seed()
    parseFile.mockResolvedValue({ requests: [], variablesUsed: [], blank: true })

    await loadTabFromFile(tab)

    expect(liveTab().unreadableOnLoad).toBeUndefined()
    expect(liveTab().readErrorOnLoad).toBeUndefined()
  })

  it('a read failure that lands after the tab closed changes nothing', async () => {
    const tab = seed()
    let reject!: (e: Error) => void
    parseFile.mockReturnValue(new Promise((_, r) => (reject = r)))

    const pending = loadTabFromFile(tab)
    useRequestStore.setState({ tabs: [], activeTabId: null, mruIds: [] })
    reject(new Error('EBUSY: resource busy or locked'))
    await pending

    expect(useRequestStore.getState().tabs).toEqual([])
  })
})
