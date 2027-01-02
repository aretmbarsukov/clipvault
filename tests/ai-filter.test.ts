import { describe, expect, it } from 'vitest'
import { DEFAULT_PARAMS, type Analysis, type Shot, type Verdict } from '../src/shared/ai'
import { carFolderFor, DEFAULT_FILTER, filterMoments, groupCars, momentLines, type Filter } from '../src/shared/ai-filter'

const verdict = (key: string | null, over: Partial<Verdict> = {}): Verdict => ({
  hasCar: key !== null, isTalkingOrVlog: false, peopleVisible: false, carCount: key ? 1 : 0,
  primaryCar: key ? { clusterKey: key, label: key, makeModelGuess: key, color: '', confidence: 0.9 } : null,
  allVisibleCars: [], shotType: 'rolling', angle: 'side', hypeScore: 8, qualityOk: true, shortNote: '', ...over
})
let at = 0
const shot = (v: Verdict | null, over: Partial<Shot> = {}, length = 4000): Shot => {
  const start = at
  at += length
  return { id: start / 1000 + 1, startMs: start, endMs: start + length, loudnessDb: -25, peakDb: -12, isSilent: false, lowBandRatio: 0.5, motionScore: 30, blank: false, keyframes: 1, sheetIndex: 0, verdict: v, review: null, manualKey: null, mark: null, ...over }
}
const analysis = (make: () => Shot[], over: Partial<Analysis> = {}): Analysis => {
  at = 0
  const shots = make().map((s, i) => ({ ...s, id: i + 1 }))
  return {
    version: 1, videoId: 'dQw4w9WgXcQ', params: DEFAULT_PARAMS, durationMs: at, vertical: false, hasAudio: true, shots, sheets: 1, doneSheets: [0],
    cars: [{ key: 'g80', label: 'Чорна BMW M3 G80', model: 'BMW M3 G80', color: 'чорний' }, { key: 'f82', label: 'Чорна BMW M4 F82', model: 'BMW M4 F82', color: 'black' }, { key: 'rs6', label: 'Сіра Audi RS6', model: 'Audi RS6', color: 'grey' }],
    aliases: {}, merged: true, reviewed: [], finished: true, cut: null, proxy: null, ...over
  }
}
const ids = (a: Analysis, filter: Partial<Filter>): number[][] => filterMoments(a, { ...DEFAULT_FILTER, ...filter }).map((m) => m.shots.map((s) => s.id))

describe('пресети', () => {
  const data = analysis(() => [
    shot(verdict('g80', { hypeScore: 9, shotType: 'drift_action' })),
    shot(verdict('g80', { hypeScore: 6, shotType: 'rolling' })),
    shot(verdict('rs6', { hypeScore: 9, shotType: 'static_beauty' })),
    shot(verdict('rs6', { hypeScore: 9, isTalkingOrVlog: true, shotType: 'talking_vlog' })),
    shot(verdict(null)),
    shot(verdict('rs6', { shotType: 'detail_closeup', peopleVisible: true })),
    shot(verdict('f82', { shotType: 'exhaust_rev', hypeScore: 5 }), { loudnessDb: -8, peakDb: -0.5 }),
    shot(verdict('f82', { shotType: 'static_beauty', qualityOk: false, hypeScore: 3 }), { isSilent: true, loudnessDb: null, peakDb: null }),
    shot(null, { blank: true }),
    shot(null)
  ])

  it('агресивний едіт: лише динамічні плани з балом від 7', () => expect(ids(data, { preset: 'hype' })).toEqual([[1]]))
  it('естетика: якісні кадри без людей і балачок', () => expect(ids(data, { preset: 'beauty' })).toEqual([[2], [3]]))
  it('звук вихлопу: машина, помітний пік, не влог', () => expect(ids(data, { preset: 'exhaust' })).toEqual([[7]]))
  it('усі машини: без влогу, порожніх і нерозпізнаних', () => expect(ids(data, { preset: 'all' })).toEqual([[1], [2], [3], [6], [7], [8]]))
  it('відсіяне показує саме те, що відкинуто', () => expect(ids(data, { car: 'rejected' })).toEqual([[4], [5], [9], [10]]))
  it('довгий план не потрапляє в агресивний едіт', () => {
    const long = analysis(() => [shot(verdict('g80', { shotType: 'drift_action' }), {}, 20_000)])
    expect(ids(long, { preset: 'hype' })).toEqual([])
  })
})

describe('топ-N', () => {
  it('бере найкращі за балом і рухом', () => {
    const data = analysis(() => [5, 9, 7, 9].map((hypeScore, i) => shot(verdict(['g80', 'rs6', 'f82', 'g80'][i]!, { hypeScore }), { motionScore: i * 10 })))
    expect(ids(data, { preset: 'top', topN: 2 })).toEqual([[4], [2]])
  })
  it('не ставить десять однакових кадрів поспіль', () => {
    const data = analysis(() => [
      ...Array.from({ length: 10 }, () => shot(verdict('g80', { hypeScore: 9 }))),
      shot(verdict('rs6', { hypeScore: 8, angle: 'front' })),
      shot(verdict('f82', { hypeScore: 8, shotType: 'drift_action' }))
    ])
    const top = ids(data, { preset: 'top', topN: 5 }).flat()
    expect(top).toHaveLength(5)
    expect(top).toEqual(expect.arrayContaining([11, 12]))
  })
})

describe('звук вихлопу', () => {
  it('спершу справжні перегазовки, далі гучніші кадри з низами мотора', () => {
    const data = analysis(() => [
      shot(verdict('g80')), shot(verdict('g80')), shot(verdict('g80')), shot(verdict('g80')),
      shot(verdict('g80'), { loudnessDb: -15, lowBandRatio: 0.1 }),
      shot(verdict('g80'), { loudnessDb: -15, lowBandRatio: 0.9 }),
      shot(verdict('g80', { shotType: 'exhaust_rev' }), { loudnessDb: -20 })
    ])
    expect(ids(data, { preset: 'exhaust' })).toEqual([[7], [6], [5]])
  })
})

describe('машини', () => {
  const data = analysis(() => [
    shot(verdict('g80')), shot(verdict('bmw_g80')), shot(verdict('f82')), shot(verdict('rs6', { carCount: 3 })), shot(verdict('rs6', { isTalkingOrVlog: true }))
  ], { aliases: { bmw_g80: 'g80' } })

  it('рахує групи з урахуванням синонімів і без влогу', () => {
    expect(groupCars(data).map((g) => [g.key, g.count, g.durationMs])).toEqual([['g80', 2, 8000], ['f82', 1, 4000], ['rs6', 1, 4000]])
  })
  it('вибір групи, кілька авто, одна машина в кадрі', () => {
    expect(ids(data, { car: 'g80' })).toEqual([[1], [2]])
    expect(ids(data, { car: 'multi' })).toEqual([[4]])
    expect(ids(data, { singleCar: true })).toEqual([[1], [2], [3]])
  })
  it.each([['тільки чорна F82', [[3]]], ['чёрная м3', [[1], [2]]], ['бмв', [[1], [2], [3]]], ['сіра ауді', [[4]]], ['феррарі', []], ['  ', [[1], [2], [3], [4]]]])('текст «%s»', (text, expected) => {
    expect(ids(data, { text })).toEqual(expected)
  })
  it('ручна група важливіша за відповідь моделі', () => {
    const moved = { ...data, shots: data.shots.map((s) => (s.id === 3 ? { ...s, manualKey: 'rs6' } : s)) }
    expect(ids(moved, { car: 'rs6' })).toEqual([[3], [4]])
    expect(groupCars(moved).map((g) => g.key)).not.toContain('f82')
  })
  it('пошук за фото обмежує список знайденими кадрами', () => expect(ids(data, { shotIds: [1, 4] })).toEqual([[1], [4]]))
})

describe('об’єднання й тривалість', () => {
  const data = analysis(() => [shot(verdict('g80')), shot(verdict('g80')), shot(verdict('rs6')), shot(verdict('g80'))])
  it('зливає сусідні кадри однієї машини', () => expect(ids(data, { join: true })).toEqual([[1, 2], [3], [4]]))
  it('відступ усередину застосовується до країв, а не між об’єднаними', () => {
    const [first] = filterMoments(data, { ...DEFAULT_FILTER, join: true, padMs: 150 })
    expect([first!.startMs, first!.endMs]).toEqual([200, 7800])
  })
  it('мін і макс тривалість рахуються за готовим відрізком', () => {
    expect(ids(data, { join: true, minSec: 5 })).toEqual([[1, 2]])
    expect(ids(data, { join: true, maxSec: 5 })).toEqual([[3], [4]])
    expect(ids(data, { minHype: 9 })).toEqual([])
  })
})

describe('передача в список кліпів', () => {
  const data = analysis(() => [shot(verdict('g80', { shotType: 'drift_action' })), shot(verdict('rs6')), shot(verdict('g80', { shotType: 'exhaust_rev' }))])
  const moments = filterMoments(data, DEFAULT_FILTER)

  it('мітки містять модель, номер і тип', () => {
    expect(momentLines(data, moments, '').map((l) => l.replace(/^\S+ /, ''))).toEqual(['m3_g80_01_drift', 'rs6_01_rolling', 'm3_g80_02_exhaust'])
  })
  it('нумерація продовжується, а вже додані відрізки не дублюються', () => {
    const [first, ...rest] = momentLines(data, moments, '')
    expect(momentLines(data, moments, `${first}\n`).map((l) => l.replace(/^\S+ /, ''))).toEqual([rest[0]!.replace(/^\S+ /, ''), 'm3_g80_02_exhaust'])
  })
  it('папка для кліпу береться з машини, яка займає більшу частину відрізка', () => {
    expect(carFolderFor(data, 3500, 7800)).toBe('Audi RS6')
    expect(carFolderFor(data, 100_000, 101_000)).toBeNull()
  })
})
