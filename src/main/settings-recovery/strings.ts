/**
 * Texts of the settings-recovery dialogs. These dialogs open before the
 * renderer exists (at startup) or while its language may be unknown, so unlike
 * the other main-process dialogs they cannot receive their texts from the
 * renderer: the two locales the app ships live here, and `strings.test.ts`
 * keeps them in step.
 */
export interface RecoveryStrings {
  title: string
  unreadableMessage: string
  /** `{code}` is the system error code, `{path}` the settings file. */
  unreadableDetail: string
  brokenMessage: string
  /** `{path}` is the settings file. */
  brokenDetail: string
  brokenDetailRestore: string
  brokenDetailReset: string
  brokenRuntimeDetail: string
  tryAgain: string
  quit: string
  close: string
  showInFolder: string
  restoreBackup: string
  restoreMemory: string
  reset: string
  resetConfirmMessage: string
  resetConfirmDetail: string
  resetConfirm: string
  cancel: string
  restoreFailed: string
}

const en: RecoveryStrings = {
  title: 'Fetchpier settings',
  unreadableMessage: "Fetchpier can't read its settings file.",
  unreadableDetail:
    'The file exists but cannot be opened (error {code}). Another program may be holding it, or its permissions may have changed. Nothing has been changed.\n\n{path}',
  brokenMessage: 'The Fetchpier settings file is damaged.',
  brokenDetail:
    'Its content is not valid settings. You can repair it by hand and try again.\n\n{path}',
  brokenDetailRestore:
    'Restore puts back the last valid configuration, saved before the last change.',
  brokenDetailReset:
    'There is no valid copy of a previous configuration. Reset replaces the file with the default settings.',
  brokenRuntimeDetail:
    'Fetchpier keeps working with the settings it read before, and does not write over the file. Restore writes those settings back.',
  tryAgain: 'Try again',
  quit: 'Quit',
  close: 'Close',
  showInFolder: 'Show in folder',
  restoreBackup: 'Restore last valid settings',
  restoreMemory: 'Restore my settings',
  reset: 'Reset to defaults…',
  resetConfirmMessage: 'Reset all settings to the defaults?',
  resetConfirmDetail:
    'Your proxy configuration, app certificates, color palettes, language, request timeout and update preferences are lost.',
  resetConfirm: 'Reset',
  cancel: 'Cancel',
  restoreFailed: 'The settings file could not be written. Nothing has been changed.'
}

const es: RecoveryStrings = {
  title: 'Configuración de Fetchpier',
  unreadableMessage: 'Fetchpier no puede leer su archivo de configuración.',
  unreadableDetail:
    'El archivo existe pero no se puede abrir (error {code}). Puede que otro programa lo tenga tomado o que hayan cambiado sus permisos. No se cambió nada.\n\n{path}',
  brokenMessage: 'El archivo de configuración de Fetchpier está dañado.',
  brokenDetail:
    'Su contenido no es una configuración válida. Podés repararlo a mano y volver a intentar.\n\n{path}',
  brokenDetailRestore:
    'Restaurar vuelve a la última configuración válida, guardada antes del último cambio.',
  brokenDetailReset:
    'No hay una copia válida de una configuración anterior. Restablecer reemplaza el archivo por la configuración predeterminada.',
  brokenRuntimeDetail:
    'Fetchpier sigue funcionando con la configuración que leyó antes y no escribe sobre el archivo. Restaurar vuelve a escribir esa configuración.',
  tryAgain: 'Reintentar',
  quit: 'Salir',
  close: 'Cerrar',
  showInFolder: 'Mostrar en la carpeta',
  restoreBackup: 'Restaurar la última configuración válida',
  restoreMemory: 'Restaurar mi configuración',
  reset: 'Restablecer valores predeterminados…',
  resetConfirmMessage: '¿Restablecer toda la configuración a los valores predeterminados?',
  resetConfirmDetail:
    'Se pierden la configuración del proxy, los certificados de la aplicación, las paletas de colores, el idioma, el tiempo de espera de las solicitudes y las preferencias de actualización.',
  resetConfirm: 'Restablecer',
  cancel: 'Cancelar',
  restoreFailed: 'No se pudo escribir el archivo de configuración. No se cambió nada.'
}

export const RECOVERY_STRINGS: Record<'en' | 'es', RecoveryStrings> = { en, es }

/** Spanish for any `es*` locale, English otherwise. */
export function recoveryStrings(locale: string | undefined | null): RecoveryStrings {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('es') ? es : en
}

export function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (m, key: string) => values[key] ?? m)
}
