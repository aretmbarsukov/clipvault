export interface Range {
  startSec: number
  endSec: number
}

export interface RangePlan {
  /** Качати відео одним файлом, а не окремими відрізками. */
  full: boolean
  ranges: Range[]
}

/** Між ключовими кадрами VP9 і AV1 на YouTube буває до 5 секунд. */
export const PAD_SEC = 5
const MERGE_GAP_SEC = 8
const FULL_SHARE = 0.58
const MAX_RANGES = 14
/** Повний файл замість багатьох запитів вигідний, лише якщо він не в рази більший. */
const MAX_OVERHEAD = 4

/** Усі точки часу в секундах ролика: кадри легкої копії та оригіналу мають різну частоту. */
export function planRanges(clips: Range[], durationSec: number | null): RangePlan {
  const limit = durationSec ?? Infinity
  const ranges: Range[] = []
  for (const clip of [...clips].sort((a, b) => a.startSec - b.startSec)) {
    const startSec = Math.max(0, clip.startSec - PAD_SEC)
    const endSec = Math.min(Math.max(limit, clip.endSec), clip.endSec + PAD_SEC)
    const last = ranges.at(-1)
    if (last && startSec - last.endSec < MERGE_GAP_SEC) last.endSec = Math.max(last.endSec, endSec)
    else ranges.push({ startSec, endSec })
  }
  const total = (): number => ranges.reduce((sum, r) => sum + r.endSec - r.startSec, 0)
  const isFull = (): boolean => durationSec !== null && (total() > durationSec * FULL_SHARE || (ranges.length > MAX_RANGES && durationSec <= total() * MAX_OVERHEAD))

  // З довгого ролика дешевше взяти трохи зайвого між сусідніми кліпами, ніж увесь файл чи двадцять запитів.
  while (ranges.length > MAX_RANGES && !isFull()) {
    let at = 1
    for (let i = 2; i < ranges.length; i++) if (gap(ranges, i) < gap(ranges, at)) at = i
    ranges[at - 1]!.endSec = ranges[at]!.endSec
    ranges.splice(at, 1)
  }
  return isFull() ? { full: true, ranges: [{ startSec: 0, endSec: durationSec! }] } : { full: false, ranges }
}

const gap = (ranges: Range[], index: number): number => ranges[index]!.startSec - ranges[index - 1]!.endSec
