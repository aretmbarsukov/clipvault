import { t } from './i18n'
import { formatTime, parseTimecodes, type Segment } from './timecodes'
import type { HeatPoint, VideoChapter } from './types'

/** Перетворення тексту таймкодів. Коментарі та рядки з помилками ніколи не губляться. */

export const toLine = (startMs: number, endMs: number, label = ''): string =>
  `${formatTime(startMs)}-${formatTime(endMs)}${label ? ` ${label}` : ''}`

export function appendLines(text: string, lines: string[]): string {
  const base = text.trimEnd()
  return [...(base ? [base] : []), ...lines].join('\n') + '\n'
}

export const removeLine = (text: string, line: number): string =>
  text
    .split(/\r\n|\r|\n/)
    .filter((_, index) => index !== line - 1)
    .join('\n')

export const replaceLine = (text: string, line: number, next: string): string =>
  text
    .split(/\r\n|\r|\n/)
    .map((current, index) => (index === line - 1 ? next : current))
    .join('\n')

/** Мітка стає частиною імені файлу, тож заборонені у Windows символи прибираємо одразу. */
export const cleanLabelInput = (label: string): string =>
  label
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .trim()

/** Текст проблеми або null, якщо відрізок можна додати. except: відрізок, який зараз редагують. */
export function rangeProblem(startMs: number | null, endMs: number | null, durationSec: number | null, segments: Segment[], except?: string): string | null {
  if (startMs === null || endMs === null) return t('Спершу задайте початок і кінець')
  if (endMs <= startMs) return t('Кінець має бути пізніше за початок')
  if (startMs < 0 || (durationSec !== null && endMs > durationSec * 1000 + 1000)) return t('Відрізок виходить за межі відео')
  if (segments.some((s) => s.startMs === startMs && s.endMs === endMs && s.id !== except)) return t('Такий відрізок уже є')
  return null
}

/** Коментар над відрізком переїжджає разом із ним. */
export function sortTimecodes(text: string): string {
  const segments = new Map(parseTimecodes(text).segments.map((s) => [s.line, s]))
  const groups: { start: number; lines: string[] }[] = []
  let pending: string[] = []
  text.split(/\r\n|\r|\n/).forEach((line, index) => {
    if (!line.trim()) return
    pending.push(line)
    const segment = segments.get(index + 1)
    if (!segment) return
    groups.push({ start: segment.startMs, lines: pending })
    pending = []
  })
  groups.sort((a, b) => a.start - b.start)
  return [...groups.flatMap((g) => g.lines), ...pending].join('\n') + '\n'
}

/** Зсуває початок і кінець кожного відрізка. Відрізок, який зник би, лишається без змін. */
export function shiftTimecodes(text: string, startDeltaMs: number, endDeltaMs: number, durationSec: number | null): string {
  const segments = new Map(parseTimecodes(text).segments.map((s) => [s.line, s]))
  const limit = durationSec === null ? Infinity : durationSec * 1000
  const shift = (segment: Segment, line: string): string => {
    const start = Math.max(0, segment.startMs + startDeltaMs)
    const end = Math.min(limit, segment.endMs + endDeltaMs)
    return start < end ? toLine(start, end, segment.label) : line
  }
  return text
    .split(/\r\n|\r|\n/)
    .map((line, index) => {
      const segment = segments.get(index + 1)
      return segment ? shift(segment, line) : line
    })
    .join('\n')
}

export const chapterLines = (chapters: VideoChapter[]): string[] =>
  chapters.filter((c) => c.endSec > c.startSec).map((c) => toLine(c.startSec * 1000, c.endSec * 1000, c.title))

const MOMENT_SEC = 14

/** Найвищі піки графіка переглядів, у порядку появи у відео. Самий початок не рахуємо: його дивляться всі. */
export function topMoments(heatmap: HeatPoint[], count = 5): string[] {
  const end = heatmap.at(-1)?.endSec ?? 0
  const peaks = heatmap
    .map((point, index) => ({ ...point, index }))
    .filter(({ value, index }) => index > 1 && value >= (heatmap[index - 1]?.value ?? 0) && value >= (heatmap[index + 1]?.value ?? 0))
    .sort((a, b) => b.value - a.value)
  const chosen: { start: number; end: number; rank: number }[] = []
  for (const peak of peaks) {
    if (chosen.length === count) break
    const center = (peak.startSec + peak.endSec) / 2
    const start = Math.max(0, Math.round(center - MOMENT_SEC / 2))
    const moment = { start, end: Math.min(Math.floor(end), start + MOMENT_SEC), rank: chosen.length + 1 }
    if (moment.end > moment.start && chosen.every((c) => moment.end <= c.start || moment.start >= c.end)) chosen.push(moment)
  }
  return chosen.sort((a, b) => a.start - b.start).map((m) => toLine(m.start * 1000, m.end * 1000, t('топ {0}', m.rank)))
}
