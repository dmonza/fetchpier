import { workspace } from '@fetchpier/core'
import type { Environment } from '@shared/types'

/**
 * List every environment in a workspace, through the core handle. Folders without
 * a `config.json` are skipped, and a missing `environments/` directory yields
 * `[]` — the same rules the desktop's `env:list` applies, sourced from the single
 * `workspace.environments.list()` so the two surfaces cannot drift.
 */
export async function listEnvironments(workspacePath: string): Promise<Environment[]> {
  return workspace.openWorkspace(workspacePath).environments.list()
}

/**
 * The same listing, also reporting the folders whose `config.json` exists but
 * cannot be read, and the ids that more than one folder holds (a folder copied by
 * hand) — the command line names them instead of letting the environment look
 * absent or acting on the wrong folder.
 */
export async function listEnvironmentsWithErrors(workspacePath: string): Promise<{
  environments: Environment[]
  unreadable: { folder: string; file: string; reason: string }[]
  duplicates: { id: string; folders: string[] }[]
}> {
  return workspace.openWorkspace(workspacePath).environments.listWithErrors()
}

/** `'a' and 'b'`, `'a', 'b' and 'c'` — the folders that share an id, quoted with `quote`. */
export function formatSharedFolders(folders: readonly string[], quote: string): string {
  const names = folders.map((f) => `${quote}${f}${quote}`)
  return names.length < 2
    ? names.join('')
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/** The advice every "share the same id" message ends with. */
export const SHARED_ID_ADVICE = 'give each of them its own id in its config.json'
