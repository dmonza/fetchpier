/**
 * The environment store keeps the listing's two reports next to the list
 * (ISS-0405): the folders whose config.json cannot be read and the ids more than
 * one folder holds. Each load replaces them; nothing merges across workspaces.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Environment, EnvironmentListing } from '../../shared/types'

type Store = typeof import('./environment').useEnvironmentStore

const dev: Environment = { id: 'env-1', name: 'dev', folder: 'dev', variables: {} }
const devCopy: Environment = { ...dev, name: 'dev-copy', folder: 'dev-copy' }

function makeApi(listings: EnvironmentListing[]): Record<string, unknown> {
  const list = vi.fn()
  for (const l of listings) list.mockResolvedValueOnce(l)
  return {
    environment: { list },
    workspaceState: { read: vi.fn().mockResolvedValue({}), setActiveEnvironment: vi.fn() },
    cookies: {
      list: vi.fn().mockResolvedValue([]),
      onChanged: vi.fn().mockReturnValue(() => undefined)
    }
  }
}

let store: Store

async function loadStore(listings: EnvironmentListing[]): Promise<void> {
  vi.resetModules()
  vi.stubGlobal('window', { api: makeApi(listings) })
  store = (await import('./environment')).useEnvironmentStore
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('environment store — listing reports (ISS-0405)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  it('starts with no reports', async () => {
    await loadStore([])
    expect(store.getState().listProblems).toEqual({ unreadable: [], duplicates: [] })
  })

  it('keeps both reports and still lists both folders of a shared id', async () => {
    await loadStore([
      {
        environments: [dev, devCopy],
        unreadable: [{ folder: 'prod' }],
        duplicates: [{ id: 'env-1', folders: ['dev', 'dev-copy'] }]
      }
    ])
    await store.getState().loadEnvironments('/ws')
    const state = store.getState()
    expect(state.environments.map((e) => e.folder)).toEqual(['dev', 'dev-copy'])
    expect(state.listProblems).toEqual({
      unreadable: [{ folder: 'prod' }],
      duplicates: [{ id: 'env-1', folders: ['dev', 'dev-copy'] }]
    })
  })

  it('replaces the reports on the next load, so a fixed folder stops being named', async () => {
    await loadStore([
      { environments: [dev], unreadable: [{ folder: 'prod' }], duplicates: [] },
      { environments: [dev], unreadable: [], duplicates: [] }
    ])
    await store.getState().loadEnvironments('/ws')
    expect(store.getState().listProblems.unreadable).toHaveLength(1)
    await store.getState().loadEnvironments('/ws')
    expect(store.getState().listProblems).toEqual({ unreadable: [], duplicates: [] })
  })
})
