// ISS-0164: the History row actions, shared by the docked list and by the main
// window running an action the Activity popout forwarded.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActivityPanelRowAction } from '../../../shared/types'

const requestState = vi.hoisted(() => ({
  tabs: [] as Array<{ id: string; filePath: string | null }>,
  openTab: vi.fn()
}))
vi.mock('../../stores/request', () => ({
  useRequestStore: { getState: () => requestState }
}))

import { runHistoryRowAction } from './history-row-actions'

const RAW =
  '# @timestamp: 2026-05-15T14:23:04.123Z\n' +
  '# @run-id: run-1\n' +
  '# @request-id: req-1\n' +
  '# @source-file: requests/foo.http\n' +
  '# @path-raw: https://api.example.com/foo?page=2\n' +
  '\n' +
  'GET https://api.example.com/foo?page=2 HTTP/1.1\n' +
  '\n' +
  '### Response\n' +
  '\n' +
  'HTTP/1.1 200 OK\n' +
  '\n' +
  'ok\n'

const t = (key: string, opts?: Record<string, unknown>): string =>
  opts ? `${key}|${JSON.stringify(opts)}` : key
const pushToast = vi.fn()
const ctx = { workspacePath: '/ws', t, pushToast }

const api = {
  history: { get: vi.fn(async (_id: string): Promise<string> => RAW) },
  filesystem: { fileExists: vi.fn(async (_p: string): Promise<boolean> => true) },
  request: {
    parseFile: vi.fn(async (_p: string): Promise<{ requests: unknown[]; requestId?: string }> => ({
      requests: []
    }))
  }
}

beforeEach(() => {
  requestState.tabs = []
  requestState.openTab.mockReset()
  pushToast.mockReset()
  api.history.get.mockReset()
  api.history.get.mockResolvedValue(RAW)
  api.filesystem.fileExists.mockReset()
  api.filesystem.fileExists.mockResolvedValue(true)
  api.request.parseFile.mockReset()
  api.request.parseFile.mockRejectedValue(new Error('ENOENT'))
  vi.stubGlobal('window', { api })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function opened(): Record<string, unknown> {
  expect(requestState.openTab).toHaveBeenCalledTimes(1)
  return requestState.openTab.mock.calls[0]![0] as Record<string, unknown>
}

describe('runHistoryRowAction — view', () => {
  it('opens the run as a read-only history tab', async () => {
    await runHistoryRowAction({ kind: 'view', entryId: 'run-1' }, ctx)
    expect(api.history.get).toHaveBeenCalledWith('run-1')
    const tab = opened()
    expect(tab).toMatchObject({ isReadOnly: true, historyEntryId: 'run-1', filePath: null })
    expect(tab.title).toBe('GET https://api.example.com/foo?page=2')
  })

  it('opens nothing when the run cannot be read', async () => {
    api.history.get.mockRejectedValue(new Error('entry not found'))
    await runHistoryRowAction({ kind: 'view', entryId: 'run-1' }, ctx)
    expect(requestState.openTab).not.toHaveBeenCalled()
  })

  it('does nothing without a workspace', async () => {
    await runHistoryRowAction({ kind: 'view', entryId: 'run-1' }, { ...ctx, workspacePath: null })
    expect(api.history.get).not.toHaveBeenCalled()
  })
})

describe('runHistoryRowAction — raw', () => {
  it('opens the file verbatim, titled from the method and the URL it carries', async () => {
    await runHistoryRowAction(
      { kind: 'raw', entryId: 'run-1', method: 'POST', url: 'https://api.example.com/a/b/c/d/e' },
      ctx
    )
    const tab = opened()
    expect(tab).toMatchObject({ isReadOnly: true, historyEntryId: 'raw:run-1', rawContent: RAW })
    expect(tab.title).toBe(
      'history.rawTabTitle|{"method":"POST","url":"https://api.example.com/a/b/c/…"}'
    )
  })

  it('opens nothing when the file cannot be read', async () => {
    api.history.get.mockRejectedValue(new Error('gone'))
    await runHistoryRowAction({ kind: 'raw', entryId: 'run-1', method: 'GET', url: 'u' }, ctx)
    expect(requestState.openTab).not.toHaveBeenCalled()
  })
})

describe('runHistoryRowAction — repeat', () => {
  it('focuses the source request when its tab is already open', async () => {
    const abs = '/ws/requests/foo.http'
    requestState.tabs = [{ id: 't1', filePath: abs }]
    await runHistoryRowAction({ kind: 'repeat', entryId: 'run-1' }, ctx)
    expect(opened()).toEqual({ filePath: abs })
  })

  it('otherwise opens an untitled request rebuilt from the run', async () => {
    await runHistoryRowAction({ kind: 'repeat', entryId: 'run-1' }, ctx)
    const tab = opened() as { filePath: unknown; request: { method: string; url: string } }
    expect(tab.filePath).toBeNull()
    expect(tab.request.method).toBe('GET')
    expect(tab.request.url).toBe('https://api.example.com/foo')
  })
})

// ISS-0078: with the source tab closed, Repeat opens the source request when its
// file still holds it (matched by `@id`), else a rebuild that sends no recorded
// placeholder and warns about what it left out.
describe('runHistoryRowAction — repeat with the source tab closed', () => {
  const runFile = (opts: { requestId?: string; sourceFile?: string; head?: string[] }): string =>
    '# @timestamp: 2026-05-15T14:23:04.123Z\n' +
    '# @run-id: run-1\n' +
    (opts.requestId ? `# @request-id: ${opts.requestId}\n` : '') +
    (opts.sourceFile ? `# @source-file: ${opts.sourceFile}\n` : '') +
    '# @path-raw: https://api.example.com/foo\n' +
    '\n' +
    'POST https://api.example.com/foo HTTP/1.1\n' +
    (opts.head ?? []).map((h) => `${h}\n`).join('') +
    '\n' +
    '### Response\n' +
    '\n' +
    'HTTP/1.1 200 OK\n' +
    '\n' +
    'ok\n'
  const parsed = (requestId?: string): { requests: unknown[]; requestId?: string } => ({
    requests: [{ method: 'POST' }],
    requestId
  })
  const repeat = (c = ctx): Promise<void> =>
    runHistoryRowAction({ kind: 'repeat', entryId: 'run-1' }, c)
  type Rebuilt = { headers: { key: string }[]; bodyType: string; body: string }
  const rebuilt = (): Rebuilt => {
    const tab = opened() as { filePath: unknown; request: Rebuilt }
    expect(tab.filePath).toBeNull()
    return tab.request
  }

  it("opens the source file when its @id is the run's request id", async () => {
    api.history.get.mockResolvedValue(
      runFile({ requestId: 'req-1', sourceFile: 'requests/a/foo.http' })
    )
    api.request.parseFile.mockResolvedValue(parsed('req-1'))
    await repeat()
    expect(api.request.parseFile).toHaveBeenCalledWith('/ws/requests/a/foo.http')
    expect(opened()).toEqual({ title: 'foo', filePath: '/ws/requests/a/foo.http' })
    expect(pushToast).not.toHaveBeenCalled()
  })

  it('opens a source file that has no @id (its runs are matched by path)', async () => {
    api.history.get.mockResolvedValue(
      runFile({ requestId: 'tab-generated', sourceFile: 'requests/foo.http' })
    )
    api.request.parseFile.mockResolvedValue(parsed(undefined))
    await repeat({ ...ctx, workspacePath: 'C:\\ws' })
    expect(api.request.parseFile).toHaveBeenCalledWith('C:\\ws\\requests\\foo.http')
    expect(opened()).toEqual({ title: 'foo', filePath: 'C:\\ws\\requests\\foo.http' })
  })

  it.each([
    ['holds another request (@id differs)', async () => parsed('req-other')],
    ['holds no request', async () => ({ requests: [], requestId: 'req-1' })],
    [
      'is gone or does not parse',
      async (): Promise<never> => {
        throw new Error('ENOENT')
      }
    ]
  ])('rebuilds the run when the source file %s', async (_label, impl) => {
    api.history.get.mockResolvedValue(
      runFile({ requestId: 'req-1', sourceFile: 'requests/foo.http' })
    )
    api.request.parseFile.mockImplementation(impl)
    await repeat()
    expect(api.request.parseFile).toHaveBeenCalledTimes(1)
    rebuilt()
  })

  it.each([
    ['carries no request id (a CLI run)', { sourceFile: 'requests/foo.http' }],
    ['has no source file', { requestId: 'req-1' }],
    ['names a path outside the workspace', { requestId: 'req-1', sourceFile: '../outside.http' }],
    ['names an absolute path', { requestId: 'req-1', sourceFile: '/etc/outside.http' }]
  ])('rebuilds without reading any file when the run %s', async (_label, opts) => {
    api.history.get.mockResolvedValue(runFile(opts))
    api.request.parseFile.mockResolvedValue(parsed('req-1'))
    await repeat()
    expect(api.request.parseFile).not.toHaveBeenCalled()
    rebuilt()
  })

  it('leaves out the redacted credential, the cookie and the file body, and warns once', async () => {
    api.history.get.mockResolvedValue(
      runFile({
        head: [
          'Authorization: Bearer <redacted>',
          'Cookie: sid=1',
          'Content-Type: image/png',
          'Accept: */*',
          '',
          '<bytes of abc__img.png — 1.2 MB>'
        ]
      })
    )
    await repeat()
    const request = rebuilt()
    expect(request.headers.map((h) => h.key)).toEqual(['Accept'])
    expect([request.bodyType, request.body]).toEqual(['none', ''])
    expect(pushToast).toHaveBeenCalledTimes(1)
    expect(pushToast).toHaveBeenCalledWith('history.repeatPartialRestore', {
      type: 'info',
      durationMs: 10_000
    })
  })

  it('does not warn when the rebuild leaves nothing out', async () => {
    api.history.get.mockResolvedValue(runFile({ head: ['Accept: */*'] }))
    await repeat()
    rebuilt()
    expect(pushToast).not.toHaveBeenCalled()
  })
})

describe('runHistoryRowAction — open source file', () => {
  const action: ActivityPanelRowAction = {
    kind: 'open-source-file',
    sourceFile: 'requests/users/list.http'
  }

  it('opens the file when it still exists', async () => {
    await runHistoryRowAction(action, ctx)
    expect(api.filesystem.fileExists).toHaveBeenCalledWith('/ws/requests/users/list.http')
    expect(opened()).toEqual({ filePath: '/ws/requests/users/list.http' })
  })

  it('joins with the workspace separator on Windows paths', async () => {
    await runHistoryRowAction(action, { ...ctx, workspacePath: 'C:\\ws' })
    expect(opened()).toEqual({ filePath: 'C:\\ws\\requests\\users\\list.http' })
  })

  it.each([
    ['is gone', async (): Promise<boolean> => false],
    [
      'cannot be checked',
      async (): Promise<boolean> => {
        throw new Error('io')
      }
    ]
  ])('toasts an error and opens nothing when the file %s', async (_label, impl) => {
    api.filesystem.fileExists.mockImplementation(impl)
    await runHistoryRowAction(action, ctx)
    expect(requestState.openTab).not.toHaveBeenCalled()
    expect(pushToast).toHaveBeenCalledWith(
      'history.expansion.errors.sourceFileMissing|{"path":"requests/users/list.http"}',
      { type: 'error' }
    )
  })
})
