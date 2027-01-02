import type { Analysis, EvalScore, Verdict } from './ai'
import { carKey } from './ai-filter'

/** Порівнює відповіді моделі з еталоном. Еталоном тут є рішення людини. */

export interface Expected {
  shotId: number
  /** true: кадр вдалий; false: сміття; null: про якість нічого не відомо. */
  good: boolean | null
  /** Група машини або null, якщо її не перевіряли. */
  car: string | null
}

/** Від цього бала кадр вважається взятим у нарізку. */
const TAKE_FROM = 5
export const isTaken = (v: Verdict): boolean => v.hasCar && !v.isTalkingOrVlog && v.qualityOk && v.hypeScore >= TAKE_FROM

const percent = (part: number, whole: number): number | null => (whole ? Math.round((part / whole) * 100) : null)

/**
 * Частка кадрів у правильних групах. Назви груп можуть відрізнятися, тож кожній групі еталона
 * відповідає одна група моделі: і зайве злиття, і зайвий поділ знижують результат.
 */
function grouping(pairs: [string, string | null][]): number | null {
  const counts = new Map<string, { truth: string; own: string; n: number }>()
  for (const [truth, own] of pairs) {
    if (own === null) continue
    const id = JSON.stringify([truth, own])
    counts.set(id, { truth, own, n: (counts.get(id)?.n ?? 0) + 1 })
  }
  const used = new Set<string>()
  let right = 0
  for (const { truth, own, n } of [...counts.values()].sort((a, b) => b.n - a.n)) {
    if (used.has(`t:${truth}`) || used.has(`o:${own}`)) continue
    used.add(`t:${truth}`).add(`o:${own}`)
    right += n
  }
  return percent(right, pairs.length)
}

export function evaluate(expected: Expected[], verdicts: ReadonlyMap<number, Verdict>, keyOf: (verdict: Verdict) => string | null): EvalScore {
  const answered = (shotId: number): Verdict | undefined => verdicts.get(shotId)
  const good = expected.filter((e) => e.good === true)
  const judged = expected.filter((e) => e.good !== null && answered(e.shotId) && isTaken(answered(e.shotId)!))
  const cars = expected.filter((e) => e.car !== null)
  return {
    missed: percent(good.filter((e) => !answered(e.shotId) || !isTaken(answered(e.shotId)!)).length, good.length),
    junk: percent(judged.filter((e) => e.good === false).length, judged.length),
    cars: grouping(cars.map((e) => [e.car!, answered(e.shotId) ? keyOf(answered(e.shotId)!) : null]))
  }
}

/** Еталон із позначок у розборі. Викинуте без причини не рахуємо: кадр міг бути просто зайвим. */
export const expectedFrom = (analysis: Analysis): Expected[] =>
  analysis.shots.flatMap((shot): Expected[] => {
    if (!shot.verdict || (!shot.mark && shot.manualKey === null)) return []
    const { mark } = shot
    const good = !mark ? null : mark.kind !== 'dropped' ? true : mark.reason && mark.reason !== 'wrong_car' ? false : null
    const car = shot.manualKey !== null || (mark && mark.kind !== 'dropped') ? carKey(analysis, shot) : null
    return good === null && car === null ? [] : [{ shotId: shot.id, good, car }]
  })
