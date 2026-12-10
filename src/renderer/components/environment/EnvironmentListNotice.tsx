import { useTranslation } from 'react-i18next'
import { AlertTriangle } from 'lucide-react'
import type { EnvironmentListing } from '../../../shared/types'

export type EnvironmentListNoticeProps = Pick<EnvironmentListing, 'unreadable' | 'duplicates'>

/**
 * The environment editor's notice for what the listing could not use
 * (ISS-0405): one line per folder whose `config.json` cannot be read (it is not
 * in the list), and one line per id that more than one folder holds (both are in
 * the list, and every operation on them is refused), each saying what to do.
 *
 * A standing condition found when the environments were listed, not the result
 * of a gesture, so it is a `status`, never an interrupting alert. Its look is
 * the editor's existing warning strip (the locked-secrets banner).
 */
export function EnvironmentListNotice({
  unreadable,
  duplicates
}: EnvironmentListNoticeProps): React.JSX.Element | null {
  const { t } = useTranslation()
  if (unreadable.length === 0 && duplicates.length === 0) return null

  return (
    <div
      role="status"
      data-env-list-notice
      // Capped and scrollable so a long report never squeezes the list and the
      // variables editor below it out of the fixed-height dialog.
      className="flex max-h-32 shrink-0 items-start gap-2 overflow-y-auto border-b border-warning/40 bg-warning/10 px-4 py-2 text-xs"
    >
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="font-medium">{t('environment.listNotice.title')}</p>
        <ul className="mt-1 list-disc space-y-0.5 pl-4">
          {unreadable.map(({ folder }) => (
            <li key={`unreadable:${folder}`} className="break-words">
              {t('environment.listNotice.unreadable', { folder })}
            </li>
          ))}
          {duplicates.map(({ id, folders }) => (
            <li key={`shared:${id}`} className="break-words">
              {t('environment.listNotice.sharedId', { folders: folders.join(', ') })}
            </li>
          ))}
        </ul>
        <p className="mt-1 text-muted-foreground">{t('environment.listNotice.reloadHint')}</p>
      </div>
    </div>
  )
}
