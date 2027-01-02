import type { Analysis, Car, Shot, ShotType } from './ai'
import { words } from './car-words'
import { toLine } from './timecode-tools'
import { parseTimecodes } from './timecodes'

/** Пресети й фільтри працюють із готового розбору, без жодного запиту в мережу. */

export type Preset = 'all' | 'hype' | 'beauty' | 'exhaust' | 'top'

export interface Filter {
  preset: Preset
  /** Ключ групи або один зі службових режимів. */
  car: 'all' | 'multi' | 'rejected' | (string & {})
  text: string
  topN: number
  minSec: number
  /** null: без обмеження. */
  maxSec: number | null
  minHype: number
  /** Лише одна машина в кадрі. */
  singleCar: boolean
  /** Об'єднувати сусідні кадри однієї машини. */
  join: boolean
  /** Відступ усередину сцени, щоб не захопити кадри сусідньої. */
  padMs: number
  /** Кадри, знайдені за фото. */
  shotIds: number[] | null
}

export const DEFAULT_FILTER: Filter = {
  preset: 'all', car: 'all', text: '', topN: 20, minSec: 0, maxSec: null, minHype: 1, singleCar: false, join: false, padMs: 150, shotIds: null
}

export interface Moment {
  id: string
  shots: Shot[]
  startMs: number
  endMs: number
  /** Найсильніший кадр відрізка: його показуємо на картці. */
  best: Shot
  car: Car | null
}

export interface CarGroup extends Car {
  count: number
  durationMs: number
}

const JOIN_GAP_MS = 1000
const MIN_PADDED_MS = 300
const HYPE_MAX_MS = 12_000
const HYPE_TYPES: ShotType[] = ['drift_action', 'rolling', 'exhaust_rev']
const BEAUTY_TYPES: ShotType[] = ['static_beauty', 'detail_closeup', 'rolling']

export function resolveKey(aliases: Record<string, string>, key: string): string {
  const seen = new Set<string>()
  let current = key
  while (aliases[current] !== undefined && !seen.has(current)) {
    seen.add(current)
    current = aliases[current]!
  }
  return current
}

export const carKey = (analysis: Pick<Analysis, 'aliases'>, shot: Shot): string | null => {
  const key = shot.manualKey ?? shot.verdict?.primaryCar?.clusterKey
  return key ? resolveKey(analysis.aliases, key) : null
}

export function carOf(analysis: Analysis, shot: Shot): Car | null {
  const key = carKey(analysis, shot)
  if (!key) return null
  const primary = shot.verdict?.primaryCar
  return analysis.cars.find((c) => c.key === key) ?? { key, label: primary?.label ?? key, model: primary?.makeModelGuess ?? '', color: primary?.color ?? '' }
}

/** Кадр із машиною і без розмов. Рішення людини важить більше за відповідь моделі. */
export function isUsable({ blank, verdict, mark, manualKey }: Shot): boolean {
  if (blank || !verdict || mark?.kind === 'dropped') return false
  return mark !== null || ((verdict.hasCar || manualKey !== null) && !verdict.isTalkingOrVlog)
}

const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0

/** Чи гучніша сцена за звичайний рівень саме цього відео: абсолютні рівні в усіх роликів різні. */
export function loudShots(analysis: Analysis): Set<number> {
  const audible = analysis.shots.filter((s) => !s.isSilent && s.loudnessDb !== null)
  const loudness = median(audible.map((s) => s.loudnessDb!))
  const peak = median(audible.map((s) => s.peakDb ?? -90))
  return new Set(audible.filter((s) => s.loudnessDb! >= loudness + 3 || (s.peakDb ?? -90) >= peak + 3 || s.verdict?.shotType === 'exhaust_rev').map((s) => s.id))
}

export const shotScore = (shot: Shot, loud = false): number => (shot.verdict?.hypeScore ?? 0) * 10 + shot.motionScore * 0.3 + (loud ? 4 : 0) + (shot.mark?.kind === 'top' ? 30 : 0)

/** Наскільки сцена схожа на живий звук мотора. Частка низів тут лише підказка. */
const engineScore = (shot: Shot): number => (shot.verdict?.shotType === 'exhaust_rev' ? 30 : 0) + (shot.loudnessDb ?? -60) + (shot.lowBandRatio ?? 0) * 10

function matchesText(car: Car | null, query: string[]): boolean {
  if (!query.length) return true
  if (!car) return false
  const own = words(`${car.key.replaceAll('_', ' ')} ${car.label} ${car.model} ${car.color}`)
  return query.every((word) => own.some((w) => w.startsWith(word)))
}

export function groupCars(analysis: Analysis): CarGroup[] {
  const groups = new Map<string, CarGroup>(analysis.cars.map((car) => [car.key, { ...car, count: 0, durationMs: 0 }]))
  for (const shot of analysis.shots.filter(isUsable)) {
    const car = carOf(analysis, shot)
    if (!car) continue
    const group = groups.get(car.key) ?? { ...car, count: 0, durationMs: 0 }
    group.count++
    group.durationMs += shot.endMs - shot.startMs
    groups.set(car.key, group)
  }
  return [...groups.values()].filter((g) => g.count).sort((a, b) => b.durationMs - a.durationMs)
}

/** Кожен наступний схожий план втрачає бали, тож у топі не буде десяти однакових кадрів поспіль. */
function pickTop(analysis: Analysis, shots: Shot[], count: number, loud: Set<number>): Shot[] {
  const rest = new Set(shots)
  const used = new Map<string, number>()
  const kind = (shot: Shot): string => `${carKey(analysis, shot)}|${shot.verdict?.shotType}|${shot.verdict?.angle}`
  const chosen: Shot[] = []
  while (chosen.length < count && rest.size) {
    let best: Shot | null = null
    let bestScore = -Infinity
    for (const shot of rest) {
      const score = shotScore(shot, loud.has(shot.id)) - (used.get(kind(shot)) ?? 0) * 6
      if (score > bestScore) [best, bestScore] = [shot, score]
    }
    chosen.push(best!)
    rest.delete(best!)
    used.set(kind(best!), (used.get(kind(best!)) ?? 0) + 1)
  }
  return chosen
}

export function filterMoments(analysis: Analysis, filter: Filter): Moment[] {
  const loud = loudShots(analysis)
  const query = words(filter.text)
  const byPreset = (shot: Shot): boolean => {
    const { shotType, hypeScore, qualityOk, peopleVisible } = shot.verdict!
    if (filter.preset === 'hype') return hypeScore >= 7 && HYPE_TYPES.includes(shotType) && shot.endMs - shot.startMs <= HYPE_MAX_MS
    if (filter.preset === 'beauty') return qualityOk && !peopleVisible && BEAUTY_TYPES.includes(shotType)
    if (filter.preset === 'exhaust') return loud.has(shot.id)
    return true
  }
  const rejected = filter.car === 'rejected'
  let shots = analysis.shots.filter((shot) => {
    if (rejected) return !isUsable(shot)
    if (!isUsable(shot) || !byPreset(shot)) return false
    if (filter.shotIds && !filter.shotIds.includes(shot.id)) return false
    if (filter.car === 'multi' ? shot.verdict!.carCount < 2 : filter.car !== 'all' && carKey(analysis, shot) !== filter.car) return false
    if (filter.singleCar && shot.verdict!.carCount !== 1) return false
    return shot.verdict!.hypeScore >= filter.minHype && matchesText(carOf(analysis, shot), query)
  })
  const ranked = !rejected && (filter.preset === 'top' || filter.preset === 'exhaust')
  if (ranked) shots = filter.preset === 'top' ? pickTop(analysis, shots, filter.topN, loud) : [...shots].sort((a, b) => engineScore(b) - engineScore(a))

  const rank = new Map(shots.map((shot, index) => [shot.id, index]))
  const runs: Shot[][] = []
  for (const shot of [...shots].sort((a, b) => a.startMs - b.startMs)) {
    const last = runs.at(-1)?.at(-1)
    const near = last && shot.startMs - last.endMs < JOIN_GAP_MS && carKey(analysis, last) === carKey(analysis, shot)
    if (filter.join && near && !rejected) runs.at(-1)!.push(shot)
    else runs.push([shot])
  }
  const moments = runs.map((run): Moment => {
    const [from, to] = [run[0]!.startMs, run.at(-1)!.endMs]
    // До десятої секунди, і завжди всередину сцени.
    const startMs = Math.ceil((from + filter.padMs) / 100) * 100
    const endMs = Math.floor((to - filter.padMs) / 100) * 100
    const padded = endMs - startMs >= MIN_PADDED_MS
    const best = run.reduce((a, b) => (shotScore(b, loud.has(b.id)) > shotScore(a, loud.has(a.id)) ? b : a))
    return { id: run.map((s) => s.id).join('-'), shots: run, startMs: padded ? startMs : from, endMs: padded ? endMs : to, best, car: carOf(analysis, best) }
  })
  const fits = moments.filter(({ startMs, endMs }) => endMs - startMs >= filter.minSec * 1000 && (filter.maxSec === null || endMs - startMs <= filter.maxSec * 1000))
  const place = (moment: Moment): number => Math.min(...moment.shots.map((s) => rank.get(s.id)!))
  return ranked ? fits.sort((a, b) => place(a) - place(b)) : fits
}

const TYPE_NAMES: Record<ShotType, string> = {
  drift_action: 'drift', rolling: 'rolling', exhaust_rev: 'exhaust', static_beauty: 'beauty', detail_closeup: 'detail', interior: 'interior', talking_vlog: 'vlog', other: 'clip'
}

/** «BMW M3 G80» -> «m3_g80»: марку відкидаємо, щоб ім'я файлу було коротким. */
function carSlug(car: Car | null): string {
  const parts = (car?.model || car?.label || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  return (parts.length > 1 ? parts.slice(1) : parts).join('_').slice(0, 30) || 'car'
}

/** Рядки таймкодів з мітками на зразок m3_g80_01_drift. Відрізки, які вже є в тексті, пропускає. */
export function momentLines(analysis: Analysis, moments: Pick<Moment, 'startMs' | 'endMs' | 'best'>[], text: string): string[] {
  const { segments } = parseTimecodes(text)
  const taken = new Set(segments.map((s) => s.id))
  const counters = new Map<string, number>()
  for (const { label } of segments) {
    const [, slug, number] = /^(.+)_(\d{2,})_[a-z]+$/.exec(label) ?? []
    if (slug) counters.set(slug, Math.max(counters.get(slug) ?? 0, Number(number)))
  }
  return moments.flatMap(({ startMs, endMs, best }) => {
    const id = `${startMs}-${endMs}`
    if (taken.has(id)) return []
    taken.add(id)
    const slug = carSlug(carOf(analysis, best))
    const number = (counters.get(slug) ?? 0) + 1
    counters.set(slug, number)
    return [toLine(startMs, endMs, `${slug}_${String(number).padStart(2, '0')}_${TYPE_NAMES[best.verdict?.shotType ?? 'other']}`)]
  })
}

/** Назва підпапки для кліпу: модель машини, яка займає більшу частину відрізка. */
export function carFolderFor(analysis: Analysis, startMs: number, endMs: number): string | null {
  const overlap = new Map<string, { car: Car; ms: number }>()
  for (const shot of analysis.shots) {
    const ms = Math.min(endMs, shot.endMs) - Math.max(startMs, shot.startMs)
    const car = ms > 0 && isUsable(shot) ? carOf(analysis, shot) : null
    if (car) overlap.set(car.key, { car, ms: ms + (overlap.get(car.key)?.ms ?? 0) })
  }
  const best = [...overlap.values()].sort((a, b) => b.ms - a.ms)[0]?.car
  return best ? best.model || best.label : null
}
