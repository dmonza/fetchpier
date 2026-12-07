/**
 * Asynchronous cleanup that must finish before the main process tears down.
 *
 * `before-quit` cannot wait for a promise, and by the time the process exits
 * its Node environment is being freed: a timer scheduled then throws inside the
 * runtime's timer queue and surfaces as the uncaught-exception dialog
 * (ISS-0256, the workspace watcher still walking the tree). `will-quit` can be
 * deferred: the handler holds it, runs the cleanup once, and quits again when
 * the cleanup settles or the cap expires, whichever comes first. Quit always
 * completes: a failed cleanup is logged, a stuck one is abandoned at the cap.
 *
 * Kept free of imports so it can live in the startup artifact; the cleanup
 * itself is handed in through `getCleanup`, which returns null until the module
 * that owns it has loaded (nothing to clean up before then).
 */

/** Upper bound on the quit delay a cleanup may add. */
export const QUIT_CLEANUP_TIMEOUT_MS = 2_000

interface QuitEvent {
  preventDefault(): void
}

/** The slice of Electron's `app` this hook uses. */
export interface QuitCleanupApp {
  on(event: 'will-quit', listener: (event: QuitEvent) => void): unknown
  quit(): void
}

export function installQuitCleanup(
  app: QuitCleanupApp,
  getCleanup: () => (() => Promise<void>) | null,
  timeoutMs: number = QUIT_CLEANUP_TIMEOUT_MS
): void {
  let state: 'idle' | 'running' | 'done' = 'idle'

  app.on('will-quit', (event) => {
    if (state === 'done') return
    if (state === 'running') {
      // A second quit request while the cleanup runs: tearing down now would
      // reopen the race. The pending cleanup quits when it settles.
      event.preventDefault()
      return
    }
    const cleanup = getCleanup()
    if (!cleanup) {
      state = 'done'
      return
    }

    event.preventDefault()
    state = 'running'
    let timer: ReturnType<typeof setTimeout> | undefined
    const capped = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs)
    })
    // Called in this tick, not on a later one: the watcher's close marks it
    // closed synchronously, before any further event-loop turn can run its walk.
    let started: Promise<void>
    try {
      started = cleanup()
    } catch (err) {
      started = Promise.reject(err)
    }
    const run = started.catch((err: unknown) => {
      console.error('[quit] cleanup failed; quitting anyway:', err)
    })
    void Promise.race([run, capped]).then(() => {
      clearTimeout(timer)
      state = 'done'
      // On a later macrotask, never from this promise chain directly: Electron
      // drains microtasks at the end of the will-quit emit, before it clears
      // its "quitting" flag for the prevented quit, and a quit() issued in
      // that window is ignored — the app would never exit.
      setImmediate(() => app.quit())
    })
  })
}
