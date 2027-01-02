import type { Analysis, Car, Cut, CutClip, Mark, Shot } from './ai'
import { carOf, loudShots, momentLines, shotScore, type Moment } from './ai-filter'

/** Чорнова нарізка: чисті функції, спільні для перегляду в renderer і скачування в main. */

export type CutSort = 'time' | 'hype' | 'car'
export type SoundBadge = 'exhaust' | 'loud' | 'quiet' | 'speech'

export interface CutItem extends CutClip {
  shots: Shot[]
  /** Найсильніша сцена відрізка: її кадр, машина й бал показуються на картці. */
  best: Shot
  car: Car | null
  mark: Mark | null
  sound: SoundBadge | null
}

export const MIN_CLIP_MS = 300
/** Нижче цієї частки низів у звуці переважає смуга голосу. */
const SPEECH_RATIO = 0.35
const QUIET_DB = -42

export const isDropped = (item: Pick<CutItem, 'mark'>): boolean => item.mark?.kind === 'dropped'

/** Підказка зі звуку ffmpeg, без розпізнавання мови, тож «можлива». */
export function soundBadge(shot: Shot, loud: boolean): SoundBadge | null {
  if (shot.isSilent || (shot.loudnessDb ?? -90) < QUIET_DB) return 'quiet'
  if (shot.verdict?.shotType === 'exhaust_rev') return 'exhaust'
  if (shot.lowBandRatio !== null && shot.lowBandRatio < SPEECH_RATIO) return 'speech'
  return loud ? ((shot.lowBandRatio ?? 0) >= 0.6 && shot.verdict?.hasCar ? 'exhaust' : 'loud') : null
}

/** Нова нарізка з відфільтрованих моментів. Межі, які вже підганяли вручну, зберігаються. */
export function buildCut(moments: Moment[], previous: Cut | null): Cut {
  const trims = previous?.trims ?? {}
  return { clips: moments.map(({ id, shots, startMs, endMs }) => ({ id, shotIds: shots.map((s) => s.id), ...(trims[id] ?? { startMs, endMs }) })), trims, approved: null }
}

export function cutItems(analysis: Analysis, sort: CutSort): CutItem[] {
  const loud = loudShots(analysis)
  const byId = new Map(analysis.shots.map((shot) => [shot.id, shot]))
  const items = (analysis.cut?.clips ?? []).flatMap((clip): CutItem[] => {
    const shots = clip.shotIds.flatMap((id) => byId.get(id) ?? [])
    if (!shots.length) return []
    const best = shots.reduce((a, b) => (shotScore(b, loud.has(b.id)) > shotScore(a, loud.has(a.id)) ? b : a))
    const dropped = shots.every((s) => s.mark?.kind === 'dropped')
    const mark = dropped ? best.mark : (shots.find((s) => s.mark && s.mark.kind !== 'dropped')?.mark ?? null)
    return [{ ...clip, shots, best, car: carOf(analysis, best), mark, sound: soundBadge(best, loud.has(best.id)) }]
  })
  const byTime = (a: CutItem, b: CutItem): number => a.startMs - b.startMs
  if (sort === 'hype') return items.sort((a, b) => shotScore(b.best, loud.has(b.best.id)) - shotScore(a.best, loud.has(a.best.id)) || byTime(a, b))
  if (sort === 'time') return items.sort(byTime)
  const size = new Map<string, number>()
  for (const { car } of items) size.set(car?.key ?? '', (size.get(car?.key ?? '') ?? 0) + 1)
  // Спершу більші групи, кадри без машини наприкінці.
  const rank = ({ car }: CutItem): number => (car ? size.get(car.key)! : 0)
  return items.sort((a, b) => rank(b) - rank(a) || (a.car?.key ?? '').localeCompare(b.car?.key ?? '') || byTime(a, b))
}

/** Сусідній кліп, який лишається в нарізці. Від викинутого кліпу рахує з його місця. */
export function neighbour(items: CutItem[], id: string | null, direction: 1 | -1): CutItem | null {
  const at = items.findIndex((item) => item.id === id)
  for (let i = at < 0 ? (direction > 0 ? 0 : items.length - 1) : at + direction; i >= 0 && i < items.length; i += direction) {
    if (!isDropped(items[i]!)) return items[i]!
  }
  return null
}

/** Що саме грати: сам кліп або кліп із запасом з обох боків. */
export const playWindow = (clip: Pick<CutClip, 'startMs' | 'endMs'>, contextMs: number, durationMs: number): { startMs: number; endMs: number } => ({
  startMs: Math.max(0, clip.startMs - contextMs),
  endMs: Math.min(durationMs, clip.endMs + contextMs)
})

/** Нові межі з кроком 0,1 с. null, якщо кліп став би надто коротким або межа не змінилася. */
export function trimmed(clip: Pick<CutClip, 'startMs' | 'endMs'>, edge: 'start' | 'end', toMs: number, durationMs: number): { startMs: number; endMs: number } | null {
  const value = Math.round(Math.min(durationMs, Math.max(0, toMs)) / 100) * 100
  const next = edge === 'start' ? { startMs: Math.min(value, clip.endMs - MIN_CLIP_MS), endMs: clip.endMs } : { startMs: clip.startMs, endMs: Math.max(value, clip.startMs + MIN_CLIP_MS) }
  if (next.startMs < 0 || (next.startMs === clip.startMs && next.endMs === clip.endMs)) return null
  return next
}

export function cutSummary(items: CutItem[]): { count: number; totalMs: number; cars: number } {
  const kept = items.filter((item) => !isDropped(item))
  return { count: kept.length, totalMs: kept.reduce((sum, c) => sum + c.endMs - c.startMs, 0), cars: new Set(kept.flatMap((c) => c.car?.key ?? [])).size }
}

/** Таймкоди залишених кліпів: ids для черги й нові рядки з мітками для списку. */
export function approvedClips(analysis: Analysis, text: string): { ids: string[]; lines: string[] } {
  const kept = cutItems(analysis, 'time').filter((item) => !isDropped(item))
  return { ids: [...new Set(kept.map((c) => `${c.startMs}-${c.endMs}`))], lines: momentLines(analysis, kept, text) }
}
