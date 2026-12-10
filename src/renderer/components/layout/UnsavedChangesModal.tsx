import { useState } from 'react'
import { AlertTriangle, FileText } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '../../lib/utils'
import { serializeTab } from '../../lib/tab-dirty'
import { withWorkspace } from '../../stores/workspaceRequired'
import { useRequestStore } from '../../stores/request'
import { requestAfterSave } from '../../lib/request-after-save'
import { basenameOfPath } from '../../lib/path'
import { hashString } from '@shared/lib/hash'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '../ui/dialog'
import type { Tab } from '../../../shared/types'

interface UnsavedChangesModalProps {
  tabs: Tab[]
  workspacePath: string | null
  /**
   * Runs after the user chooses Save or Discard (REQ-0095). Defaults to
   * confirming a window close; other guards inject their own follow-up (switch
   * workspace, close tabs, etc.). Always invoked *after* the save loop so an
   * untitled tab is written into the still-active (outgoing) workspace first.
   */
  onProceed?: () => Promise<void>
  onClose: () => void
}

/**
 * Record a save made by the prompt on the tab in the store, as the editor's own
 * save does (ISS-0390): when the action is held back by a conflicted tab, the
 * written tabs stay open, and a stale baseline would make the watcher's echo of
 * this write look like an external change (a false conflict). An untitled tab
 * takes the path it was written to, so its next save does not write a second file.
 */
function recordSaved(tab: Tab, filePath: string, content: string): void {
  const { tabs, updateTab, markClean } = useRequestStore.getState()
  if (!tabs.some((t) => t.id === tab.id)) return
  updateTab(tab.id, {
    request: requestAfterSave(tab.request),
    normalizedOnLoad: false,
    loadWarnings: undefined,
    removedOnDisk: false,
    ...(tab.filePath ? {} : { filePath, title: basenameOfPath(filePath).replace(/\.http$/, '') })
  })
  markClean(tab.id, hashString(content))
}

export function UnsavedChangesModal({
  tabs,
  workspacePath,
  onProceed,
  onClose
}: UnsavedChangesModalProps): React.JSX.Element {
  const { t } = useTranslation()
  const [saving, setSaving] = useState(false)
  const proceed = onProceed ?? ((): Promise<void> => window.api.window.closeConfirmed())

  // ISS-0390: the live flag, not only the guard's snapshot — the watcher can flag
  // a conflict while the prompt is open, and the label must match what Save does.
  const liveTabs = useRequestStore((s) => s.tabs)
  const isConflicted = (tab: Tab): boolean =>
    tab.conflict === true || liveTabs.some((t) => t.id === tab.id && t.conflict === true)
  const hasConflict = tabs.some(isConflicted)

  const writeAllAndProceed = async (): Promise<void> => {
    let untitledCounter = 1
    const conflicted: Tab[] = []
    for (const tab of tabs) {
      // ISS-0053: the tab's file holds no request the editor could read, so the
      // tab never held its content; writing would replace it. Never save it here.
      if (tab.unreadableOnLoad) continue
      // ISS-0390: another tool changed the file while the tab held edits. Writing
      // would overwrite that content without the Reload / Keep choice; leave it.
      const live = useRequestStore.getState().tabs.find((t) => t.id === tab.id)
      if (tab.conflict || live?.conflict) {
        conflicted.push(tab)
        continue
      }
      const content = serializeTab(tab)
      let filePath = tab.filePath
      if (filePath) {
        await window.api.filesystem.writeFile(filePath, content)
      } else {
        filePath = (await window.api.filesystem.findAvailableUntitledPath(untitledCounter)).filePath
        untitledCounter++
        await window.api.filesystem.writeFile(filePath, content)
      }
      recordSaved(tab, filePath, content)
    }
    if (conflicted.length > 0) {
      // ISS-0390: the action (close tab / window / workspace) is not run while a
      // conflicted tab would be dropped; its banner offers Reload / Keep instead.
      useRequestStore.getState().setActiveTab(conflicted[0].id)
      onClose()
      return
    }
    await proceed()
    onClose()
  }

  const handleSaveAndClose = async (): Promise<void> => {
    setSaving(true)
    try {
      // REQ menu coherence §6.11: an untitled tab used to be dropped here
      // without a word when no workspace was open — the user pressed "save"
      // and lost the content. Ask for a workspace instead, and only proceed
      // once there is somewhere to write.
      const hasUntitled = tabs.some((tab) => !tab.filePath)
      if (hasUntitled && !workspacePath) {
        setSaving(false)
        void withWorkspace(writeAllAndProceed)
        return
      }
      await writeAllAndProceed()
    } catch (err) {
      console.error('[UnsavedChangesModal] Failed to save:', err)
      setSaving(false)
    }
  }

  const handleCloseWithoutSaving = async (): Promise<void> => {
    await proceed()
    onClose()
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose()
      }}
    >
      <DialogContent className="max-w-md" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{t('closeGuard.title')}</DialogTitle>
          <DialogDescription>{t('closeGuard.message')}</DialogDescription>
        </DialogHeader>

        <ul className="max-h-48 overflow-auto rounded border border-border bg-surface-2 px-3 py-2 space-y-1">
          {tabs.map((tab) => (
            <li key={tab.id} className="flex items-center gap-2 text-xs">
              <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span className="flex-1 truncate text-foreground">{tab.title}</span>
              {!tab.filePath && !workspacePath && (
                <span className="shrink-0 italic text-muted-foreground">
                  {t('closeGuard.unsavedLabel')}
                </span>
              )}
              {isConflicted(tab) && (
                <span className="shrink-0 italic text-warning-text">
                  {t('closeGuard.conflictLabel')}
                </span>
              )}
            </li>
          ))}
        </ul>

        {hasConflict && (
          <p className="flex items-start gap-2 text-xs text-warning-text">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{t('closeGuard.conflictNotice')}</span>
          </p>
        )}

        <DialogFooter>
          <button
            type="button"
            className="rounded px-3 py-1.5 text-xs hover:bg-accent disabled:opacity-50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={onClose}
            disabled={saving}
          >
            {t('closeGuard.cancel')}
          </button>
          <button
            type="button"
            className={cn(
              'rounded px-3 py-1.5 text-xs hover:bg-accent disabled:opacity-50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
              'border border-border'
            )}
            onClick={handleCloseWithoutSaving}
            disabled={saving}
          >
            {t('closeGuard.closeWithoutSaving')}
          </button>
          <button
            type="button"
            className="rounded bg-primary px-3 py-1.5 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={handleSaveAndClose}
            disabled={saving}
          >
            {t('closeGuard.saveAndClose')}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
