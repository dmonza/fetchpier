/**
 * The text shown for a failed cookie-jar operation. The jar's typed failures are
 * named by the token their message leads with (the code does not survive IPC as
 * a property) and get their translated explanation: an unreadable jar file
 * (`COOKIE_JAR_UNREADABLE`), and an edit that would give a cookie the identity
 * another stored cookie holds (`COOKIE_IDENTITY_CONFLICT`), and a domain no
 * request host could equal, such as one with a port or a scheme
 * (`COOKIE_DOMAIN_INVALID`). Any other failure keeps its own message.
 */
export function cookieErrorText(err: unknown, t: (key: string) => string): string {
  const msg = err instanceof Error ? err.message : String(err)
  if (msg.includes('COOKIE_JAR_UNREADABLE')) return t('cookies.errors.jarUnreadable')
  if (msg.includes('COOKIE_IDENTITY_CONFLICT')) return t('cookies.errors.identityConflict')
  if (msg.includes('COOKIE_DOMAIN_INVALID')) return t('cookies.errors.domainInvalid')
  return msg
}
