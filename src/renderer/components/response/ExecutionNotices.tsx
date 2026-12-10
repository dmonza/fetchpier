import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, X } from 'lucide-react'
import type { ExecutionWarning, HeaderNotSentReason } from '../../../shared/types'

/**
 * The advisories shown as a dismissible notice in the response area: the ones
 * about the send itself that would otherwise only have reached a log — the cookie
 * jar or TLS material could not be used, several client certificates tied (the first was
 * presented), a client certificate went out with an unresolved passphrase, HTTP/2 was
 * downgraded, a Content-Type was replaced, a hand-written header was not sent, a script write could not be saved, an
 * encrypted local value was ignored because the shared environment no longer marks it secret, a
 * hand-edited workspace HTTP setting was invalid and its default was used. Cookie advisories
 * belong to the Cookies section, decoding ones to the size indicator, and variable / query
 * ones to the editor; they are deliberately not repeated here.
 */
type NoticeWarning = Extract<
  ExecutionWarning,
  {
    code:
      | 'COOKIE_JAR_UNAVAILABLE'
      | 'TLS_MATERIAL_UNAVAILABLE'
      | 'TLS_CLIENT_CERT_AMBIGUOUS'
      | 'TLS_PASSPHRASE_UNRESOLVED'
      | 'HTTP2_DOWNGRADED'
      | 'CONTENT_TYPE_REPLACED'
      | 'HEADER_NOT_SENT'
      | 'ENV_WRITE_NOT_PERSISTED'
      | 'LOCAL_SECRET_ORPHANED'
      | 'HTTP_SETTING_INVALID'
  }
>

const NOTICE_CODES: ReadonlySet<ExecutionWarning['code']> = new Set([
  'COOKIE_JAR_UNAVAILABLE',
  'TLS_MATERIAL_UNAVAILABLE',
  'TLS_CLIENT_CERT_AMBIGUOUS',
  'TLS_PASSPHRASE_UNRESOLVED',
  'HTTP2_DOWNGRADED',
  'CONTENT_TYPE_REPLACED',
  'HEADER_NOT_SENT',
  'ENV_WRITE_NOT_PERSISTED',
  'LOCAL_SECRET_ORPHANED',
  'HTTP_SETTING_INVALID'
])

/** ISS-0023 — the message for each reason a hand-written header was not sent. */
const HEADER_NOT_SENT_KEY: Record<HeaderNotSentReason, string> = {
  EXPECT_UNSUPPORTED: 'response.notices.headerNotSentExpect',
  LENGTH_MISMATCH: 'response.notices.headerNotSentLength',
  TRANSPORT_MANAGED: 'response.notices.headerNotSentManaged'
}

export function noticeWarningsOf(warnings: ExecutionWarning[] | undefined): NoticeWarning[] {
  return (warnings ?? []).filter((w): w is NoticeWarning => NOTICE_CODES.has(w.code))
}

interface ExecutionNoticesProps {
  warnings: ExecutionWarning[] | undefined
}

export function ExecutionNotices({ warnings }: ExecutionNoticesProps): React.JSX.Element | null {
  const { t } = useTranslation()
  const [dismissedFor, setDismissedFor] = useState<ExecutionWarning[] | undefined>(undefined)
  const notices = noticeWarningsOf(warnings)
  // Dismissal is per send: a new result (a new array) shows its notices again.
  if (notices.length === 0 || dismissedFor === warnings) return null

  const message = (w: NoticeWarning): string => {
    switch (w.code) {
      case 'COOKIE_JAR_UNAVAILABLE':
        return w.phase === 'read'
          ? t('response.notices.cookieJarRead', { reason: w.reason })
          : t('response.notices.cookieJarPersist', { reason: w.reason })
      case 'TLS_MATERIAL_UNAVAILABLE':
        return t('response.notices.tls', { reason: w.reason })
      case 'TLS_CLIENT_CERT_AMBIGUOUS': {
        const values = {
          count: w.count,
          origin: w.origin,
          scope: t(`response.notices.tlsScope.${w.scope}`),
          position: w.position
        }
        return w.file
          ? t('response.notices.tlsClientCertAmbiguous', { ...values, file: w.file })
          : t('response.notices.tlsClientCertAmbiguousNoFile', values)
      }
      case 'TLS_PASSPHRASE_UNRESOLVED':
        return t('response.notices.tlsPassphraseUnresolved', {
          count: w.names.length,
          names: w.names.map((n) => `"${n}"`).join(', ')
        })
      case 'HTTP2_DOWNGRADED':
        return t('response.notices.http2Downgraded')
      case 'CONTENT_TYPE_REPLACED':
        return t('response.notices.contentTypeReplaced')
      case 'HEADER_NOT_SENT':
        return t(HEADER_NOT_SENT_KEY[w.reason], { name: w.name })
      case 'LOCAL_SECRET_ORPHANED':
        return w.shared === 'plain'
          ? t('response.notices.localSecretOrphanedPlain', { name: w.name })
          : t('response.notices.localSecretOrphanedAbsent', { name: w.name })
      case 'HTTP_SETTING_INVALID':
        return w.field === 'http'
          ? t('response.notices.httpSettingsBlockInvalid')
          : t('response.notices.httpSettingInvalid', { field: w.field })
      case 'ENV_WRITE_NOT_PERSISTED':
        switch (w.reason) {
          case 'KEY_MISSING':
            return t('response.notices.envWriteKeyMissing', { name: w.name })
          case 'LOCAL_KEY_MISMATCH':
            return t('response.notices.envWriteKeyMismatch', { name: w.name })
          case 'WRITE_FAILED':
            return t('response.notices.envWriteFailed', { name: w.name })
        }
    }
  }

  return (
    <div
      role="status"
      className="flex items-start gap-2 border-b border-border bg-warning/10 px-3 py-2 text-xs text-foreground"
    >
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning-text" aria-hidden />
      <ul className="flex-1 space-y-0.5">
        {notices.map((w, i) => (
          <li key={`${w.code}-${i}`}>{message(w)}</li>
        ))}
      </ul>
      <button
        type="button"
        onClick={() => setDismissedFor(warnings)}
        className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
        aria-label={t('response.notices.dismiss')}
        title={t('response.notices.dismiss')}
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}
