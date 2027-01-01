import { fileTime } from '@shared/timecodes'

const RESERVED = /^(con|prn|aux|nul|com[0-9\u00B9\u00B2\u00B3]|lpt[0-9\u00B9\u00B2\u00B3])(\.|$)/i

/** Робить з довільного тексту безпечне для Windows ім'я файлу або папки. */
export function safeName(text: string, maxLength: number, fallback = ''): string {
  let name = text
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  name = [...name].slice(0, maxLength).join('').replace(/^[. ]+|[. ]+$/g, '')
  if (!name) return fallback
  return RESERVED.test(name) ? `_${name}` : name
}

/** Додає « (2)», « (3)»… доки ім'я не стане вільним. */
export function uniqueName(base: string, extension: string, isTaken: (name: string) => boolean): string {
  for (let n = 1; ; n++) {
    const name = `${base}${n === 1 ? '' : ` (${n})`}${extension}`
    if (!isTaken(name)) return name
  }
}

/** «02.13-03.06»: таймкод і, якщо її вписано, мітка. Двокрапку Windows в іменах файлів забороняє. */
export function clipBaseName(clip: { startMs: number; endMs: number; label: string }): string {
  return `${fileTime(clip.startMs)}-${fileTime(clip.endMs)} ${safeName(clip.label, 60)}`.trim()
}
