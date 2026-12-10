import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { DEFAULT_REQUEST_STATE, type Tab } from '../../../shared/types'

vi.mock('react-i18next', () => ({
  useTranslation: (): { t: (k: string) => string } => ({ t: (key) => key })
}))

// Asks for a workspace only for an untitled tab with none open; not exercised here.
vi.mock('../../stores/workspaceRequired', () => ({
  withWorkspace: (fn: () => Promise<void>): Promise<void> => fn()
}))

import { UnsavedChangesModal } from './UnsavedChangesModal'
import { useRequestStore } from '../../stores/request'
import { hashString } from '@shared/lib/hash'

const writeFile = vi.fn().mockResolvedValue(undefined)
const findAvailableUntitledPath = vi.fn()
let root: Root | null = null
let container: HTMLDivElement | null = null

beforeEach(() => {
  writeFile.mockClear()
  findAvailableUntitledPath.mockReset()
  useRequestStore.setState({ tabs: [], activeTabId: null, mruIds: [] })
  ;(window as unknown as { api: unknown }).api = {
    filesystem: { writeFile, findAvailableUntitledPath },
    window: { closeConfirmed: vi.fn().mockResolvedValue(undefined) }
  }
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  container?.remove()
  root = null
  container = null
})

const tab = (id: string, overrides: Partial<Tab> = {}): Tab => ({
  id,
  title: id,
  filePath: `/ws/requests/${id}.http`,
  isDirty: true,
  request: { ...DEFAULT_REQUEST_STATE, url: `https://api.example.com/${id}` },
  response: null,
  isLoading: false,
  error: null,
  requestId: `req-${id}`,
  mode: 'permanent',
  cleanHash: 'stale-baseline',
  ...overrides
})

describe('UnsavedChangesModal', () => {
  it('never writes a tab whose file has no readable request, and saves the others (ISS-0053)', async () => {
    const onProceed = vi.fn().mockResolvedValue(undefined)
    const onClose = vi.fn()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() =>
      root!.render(
        <UnsavedChangesModal
          tabs={[tab('unreadable', { unreadableOnLoad: true }), tab('users')]}
          workspacePath="/ws"
          onProceed={onProceed}
          onClose={onClose}
        />
      )
    )
    const save = [...document.body.querySelectorAll('button')].find(
      (b) => b.textContent === 'closeGuard.saveAndClose'
    )!
    await act(async () => save.click())

    expect(writeFile).toHaveBeenCalledTimes(1)
    expect(writeFile).toHaveBeenCalledWith('/ws/requests/users.http', expect.any(String))
    expect(onProceed).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

// ISS-0390: a tab flagged "changed on disk" is never written by the prompt's Save;
// the action is left undone and the first such tab is activated for its banner.
describe('UnsavedChangesModal — tabs changed on disk (ISS-0390)', () => {
  const render = (tabs: Tab[], onProceed = vi.fn().mockResolvedValue(undefined)) => {
    const onClose = vi.fn()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() =>
      root!.render(
        <UnsavedChangesModal
          tabs={tabs}
          workspacePath="/ws"
          onProceed={onProceed}
          onClose={onClose}
        />
      )
    )
    return { onProceed, onClose }
  }
  const button = (label: string): HTMLButtonElement =>
    [...document.body.querySelectorAll('button')].find((b) => b.textContent === label)!
  const seedStore = (tabs: Tab[], activeTabId: string | null = null): void => {
    useRequestStore.setState({ tabs, activeTabId, mruIds: tabs.map((t) => t.id) })
  }

  it('saves the other tabs, does not proceed, closes and activates the conflicted tab', async () => {
    const tabs = [tab('users'), tab('orders', { conflict: true })]
    seedStore(tabs, 'users')
    const { onProceed, onClose } = render(tabs)

    await act(async () => button('closeGuard.saveAndClose').click())

    expect(writeFile).toHaveBeenCalledTimes(1)
    expect(writeFile).toHaveBeenCalledWith('/ws/requests/users.http', expect.any(String))
    expect(onProceed).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(useRequestStore.getState().activeTabId).toBe('orders')
  })

  it('honors a conflict flagged in the store after the prompt opened', async () => {
    const snapshot = [tab('users'), tab('orders')]
    seedStore([snapshot[0], { ...snapshot[1], conflict: true }])
    const { onProceed } = render(snapshot)

    await act(async () => button('closeGuard.saveAndClose').click())

    expect(writeFile).toHaveBeenCalledTimes(1)
    expect(writeFile).toHaveBeenCalledWith('/ws/requests/users.http', expect.any(String))
    expect(onProceed).not.toHaveBeenCalled()
    expect(useRequestStore.getState().activeTabId).toBe('orders')
  })

  it('activates the first conflicted tab in list order', async () => {
    const tabs = [tab('a', { conflict: true }), tab('b', { conflict: true })]
    seedStore(tabs, 'b')
    render(tabs)

    await act(async () => button('closeGuard.saveAndClose').click())

    expect(writeFile).not.toHaveBeenCalled()
    expect(useRequestStore.getState().activeTabId).toBe('a')
  })

  it('records each written tab as saved, so the watcher echo of the write is not a conflict', async () => {
    const untitled = tab('draft', { filePath: null, title: 'Untitled 1' })
    const tabs = [tab('users'), untitled, tab('orders', { conflict: true })]
    seedStore(tabs)
    findAvailableUntitledPath.mockResolvedValue({
      filePath: '/ws/requests/untitled-1.http',
      name: 'untitled-1.http'
    })
    render(tabs)

    await act(async () => button('closeGuard.saveAndClose').click())

    const live = useRequestStore.getState().tabs
    const users = live.find((t) => t.id === 'users')!
    const written = writeFile.mock.calls.find((c) => c[0] === '/ws/requests/users.http')![1]
    expect(users.isDirty).toBe(false)
    expect(users.cleanHash).toBe(hashString(written as string))
    const draft = live.find((t) => t.id === 'draft')!
    expect(draft.filePath).toBe('/ws/requests/untitled-1.http')
    expect(draft.title).toBe('untitled-1')
    expect(draft.isDirty).toBe(false)
    expect(live.find((t) => t.id === 'orders')!.isDirty).toBe(true)
  })

  it('labels a conflicted row and shows the notice only when a tab is conflicted', () => {
    const tabs = [tab('users'), tab('orders', { conflict: true })]
    seedStore(tabs)
    render(tabs)
    expect(document.body.textContent).toContain('closeGuard.conflictLabel')
    expect(document.body.textContent).toContain('closeGuard.conflictNotice')
    act(() => root!.unmount())
    root = null

    const plain = [tab('users')]
    seedStore(plain)
    render(plain)
    expect(document.body.textContent).not.toContain('closeGuard.conflictLabel')
    expect(document.body.textContent).not.toContain('closeGuard.conflictNotice')
  })

  it('Close without saving still proceeds without writing a conflicted tab', async () => {
    const tabs = [tab('orders', { conflict: true })]
    seedStore(tabs)
    const { onProceed, onClose } = render(tabs)

    await act(async () => button('closeGuard.closeWithoutSaving').click())

    expect(writeFile).not.toHaveBeenCalled()
    expect(onProceed).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
