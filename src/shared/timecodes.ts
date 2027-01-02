import { t } from './i18n'

export interface Segment {
  id: string
  line: number
  startMs: number
  endMs: number
  label: string
}

export interface TimecodeIssue {
  line: number
  text: string
  message: string
}

export interface ParsedTimecodes {
  segments: Segment[]
  issues: TimecodeIssue[]
  totalMs: number
}

const TIME = String.raw`(?:\d{1,2}:)?\d{1,3}:\d{1,2}(?:[.,]\d{1,3})?`
const DASH = String.raw`[-\u2010-\u2015\u2212]`
const LINE = new RegExp(String.raw`^(${TIME})\s*${DASH}\s*(${TIME})(?:\s+(.*))?$`)

/** YouTube округлює тривалість до секунди, тож пів секунди зверху не є помилкою. */
const DURATION_TOLERANCE_MS = 1000

export function parseTime(text: string): number | null {
  const [whole = '', fraction = ''] = text.split(/[.,]/)
  const parts = whole.split(':').map(Number)
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isInteger(n))) return null
  const seconds = parts.at(-1)!
  const minutes = parts.at(-2)!
  const hours = parts.length === 3 ? parts[0]! : 0
  if (seconds > 59 || (parts.length === 3 && minutes > 59)) return null
  return (hours * 3600 + minutes * 60 + seconds) * 1000 + Number(fraction.padEnd(3, '0') || 0)
}

export function parseTimecodes(text: string, durationSec: number | null = null): ParsedTimecodes {
  const segments: Segment[] = []
  const issues: TimecodeIssue[] = []
  const seen = new Map<string, number>()

  text.split(/\r\n|\r|\n/).forEach((raw, index) => {
    const line = index + 1
    const value = raw.replace(/[\s\u200B\uFEFF]+/g, ' ').trim()
    if (!value || value.startsWith('#')) return
    const fail = (message: string): void => void issues.push({ line, text: value, message })

    const match = LINE.exec(value)
    if (!match) return fail(t('не схоже на таймкод, очікується 01:20-01:45'))
    const startMs = parseTime(match[1]!)
    const endMs = parseTime(match[2]!)
    if (startMs === null || endMs === null) return fail(t('секунди й хвилини мають бути від 0 до 59'))
    if (startMs >= endMs) return fail(t('початок має бути раніше за кінець'))
    if (durationSec !== null && endMs > durationSec * 1000 + DURATION_TOLERANCE_MS) {
      return fail(t('виходить за тривалість відео ({0})', formatTime(durationSec * 1000)))
    }
    const id = `${startMs}-${endMs}`
    const first = seen.get(id)
    if (first !== undefined) return fail(t('дублює рядок {0}', first))
    seen.set(id, line)
    segments.push({ id, line, startMs, endMs, label: cleanLabel(match[3] ?? '') })
  })

  return { segments, issues, totalMs: segments.reduce((sum, s) => sum + s.endMs - s.startMs, 0) }
}

function cleanLabel(label: string): string {
  return label.replace(/^[\s\-\u2010-\u2015|:]+/, '').trim()
}

/** 80000 → «01:20», 3723500 → «1:02:03.5» */
export function formatTime(ms: number): string {
  const { h, m, s, f } = split(ms)
  const tail = `${pad(m)}:${pad(s)}${f ? `.${String(f).padStart(3, '0').replace(/0+$/, '')}` : ''}`
  return h ? `${h}:${tail}` : tail
}

/** Годинник плеєра сталої ширини: 754.52 → «00:12:34.5» */
export function formatClock(seconds: number): string {
  const tenths = Math.floor(Math.max(0, seconds) * 10 + 1e-6)
  const { h, m, s } = split(tenths * 100)
  return `${pad(h)}:${pad(m)}:${pad(s)}.${tenths % 10}`
}

/** Той самий час для імені файлу: 133000 → «02.13», 3723500 → «1.02.03,5» */
export function fileTime(ms: number): string {
  return formatTime(ms).replace('.', ',').replaceAll(':', '.')
}

function split(ms: number): { h: number; m: number; s: number; f: number } {
  const total = Math.floor(ms / 1000)
  return { h: Math.floor(total / 3600), m: Math.floor(total / 60) % 60, s: total % 60, f: Math.round(ms % 1000) }
}

const pad = (n: number): string => String(n).padStart(2, '0')
