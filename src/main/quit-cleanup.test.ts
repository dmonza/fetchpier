import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installQuitCleanup, QUIT_CLEANUP_TIMEOUT_MS } from './quit-cleanup'

/**
 * ISS-0256: the workspace watcher must be stopped before the process tears
 * down. The hook defers `will-quit` until the cleanup settles (or times out),
 * runs it once, and then quits again.
 */

class FakeApp extends EventEmitter {
  quit = vi.fn(() => {
    this.emitWillQuit()
  })

  /** Emits `will-quit` and reports whether a listener prevented it. */
  emitWillQuit(): boolean {
    let prevented = false
    this.emit('will-quit', {
      preventDefault: () => {
        prevented = true
      }
    })
    return prevented
  }
}

/** Drains microtasks only: still inside what Electron treats as the will-quit dispatch. */
const flushMicrotasks = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

/** Drains microtasks, then lets one macrotask turn run. */
const flush = async (): Promise<void> => {
  await flushMicrotasks()
  await new Promise<void>((resolve) => setImmediate(resolve))
}

describe('installQuitCleanup (ISS-0256)', () => {
  let app: FakeApp

  beforeEach(() => {
    app = new FakeApp()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('lets the quit through untouched when no cleanup is registered', () => {
    installQuitCleanup(app, () => null)
    expect(app.emitWillQuit()).toBe(false)
    expect(app.quit).not.toHaveBeenCalled()
  })

  it('defers the quit until the cleanup settles, then quits once', async () => {
    let settle!: () => void
    const cleanup = vi.fn(() => new Promise<void>((resolve) => (settle = resolve)))
    installQuitCleanup(app, () => cleanup)

    expect(app.emitWillQuit()).toBe(true)
    expect(cleanup).toHaveBeenCalledTimes(1)
    await flush()
    expect(app.quit).not.toHaveBeenCalled()

    settle()
    await flush()
    expect(app.quit).toHaveBeenCalledTimes(1)
    // The re-entrant will-quit raised by that quit passed through.
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(app.emitWillQuit()).toBe(false)
  })

  it('re-quits on a later macrotask, never inside the will-quit dispatch', async () => {
    // Electron drains microtasks before it clears its quitting flag after a
    // prevented will-quit; a quit() issued in that window is silently ignored
    // and the app never exits.
    installQuitCleanup(app, () => () => Promise.resolve())

    expect(app.emitWillQuit()).toBe(true)
    await flushMicrotasks()
    expect(app.quit).not.toHaveBeenCalled()
    await flush()
    expect(app.quit).toHaveBeenCalledTimes(1)
  })

  it('quits at the timeout when the cleanup never settles', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const cleanup = vi.fn(() => new Promise<void>(() => {}))
    installQuitCleanup(app, () => cleanup)

    expect(app.emitWillQuit()).toBe(true)
    await vi.advanceTimersByTimeAsync(QUIT_CLEANUP_TIMEOUT_MS - 1)
    expect(app.quit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    // The re-quit runs on the next macrotask (setImmediate is left real).
    await flush()
    expect(app.quit).toHaveBeenCalledTimes(1)
  })

  it('logs a failed cleanup and quits anyway', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    installQuitCleanup(app, () => () => Promise.reject(new Error('close failed')))

    expect(app.emitWillQuit()).toBe(true)
    await flush()
    expect(error).toHaveBeenCalled()
    expect(app.quit).toHaveBeenCalledTimes(1)
  })

  it('quits when the cleanup throws before returning a promise', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    installQuitCleanup(app, () => () => {
      throw new Error('sync failure')
    })

    expect(app.emitWillQuit()).toBe(true)
    await flush()
    expect(app.quit).toHaveBeenCalledTimes(1)
  })

  it('holds a second will-quit while the cleanup runs, without running it again', async () => {
    let settle!: () => void
    const cleanup = vi.fn(() => new Promise<void>((resolve) => (settle = resolve)))
    installQuitCleanup(app, () => cleanup)

    expect(app.emitWillQuit()).toBe(true)
    expect(app.emitWillQuit()).toBe(true)
    expect(cleanup).toHaveBeenCalledTimes(1)

    settle()
    await flush()
    expect(app.quit).toHaveBeenCalledTimes(1)
  })

  it('clears its timeout once the cleanup settles', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    installQuitCleanup(app, () => () => Promise.resolve())

    app.emitWillQuit()
    await flush()
    expect(app.quit).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})
