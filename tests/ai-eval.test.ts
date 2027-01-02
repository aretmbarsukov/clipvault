import { describe, expect, it } from 'vitest'
import { DEFAULT_PARAMS, type Analysis, type EvalScore, type Shot, type Verdict } from '../src/shared/ai'
import { evaluate, expectedFrom, type Expected } from '../src/shared/ai-eval'
import { resolveKey } from '../src/shared/ai-filter'
import { differ, duplicates } from '../src/main/ai/cars'
import { applyMerges, parseMerges, parseVerdicts } from '../src/main/ai/schema'

/**
 * Еталонні випадки: що насправді в кадрі, і що відповідає модель, разом із типовими огріхами відповідей.
 * Самі відповіді написані вручну: вони перевіряють обробку, а не зір моделі.
 */
type Raw = Record<string, unknown>
const car = (clusterKey: string, makeModelGuess: string, color: string, confidence: unknown = 0.9): Raw => ({ clusterKey, label: `${color} ${makeModelGuess}`, makeModelGuess, color, confidence })
const raw = (shotId: unknown, primaryCar: Raw | null, over: Raw = {}): Raw => ({
  shotId, hasCar: primaryCar !== null, isTalkingOrVlog: false, peopleVisible: false, carCount: 1, primaryCar, allVisibleCars: [], shotType: 'rolling', angle: 'side', hypeScore: 7, qualityOk: true, shortNote: 'їде', ...over
})
const good = (shotId: number, group: string): Expected => ({ shotId, good: true, car: group })
const junk = (shotId: number): Expected => ({ shotId, good: false, car: null })

/** Той самий шлях, що в розборі: відповіді сіток, очевидні дублікати, злиття від моделі, ще раз дублікати. */
function score(expected: Expected[], responses: string[], merges = '{"merges": []}'): EvalScore {
  const verdicts = new Map<number, Verdict>(responses.flatMap((text) => [...parseVerdicts(text, expected.map((e) => e.shotId))]))
  let cars = [...new Map([...verdicts.values()].flatMap(({ primaryCar: c }) => (c ? [[c.clusterKey, { key: c.clusterKey, label: c.label, model: c.makeModelGuess, color: c.color }] as const] : []))).values()]
  let aliases: Record<string, string> = {}
  for (const step of [() => duplicates(cars), () => parseMerges(merges) ?? [], () => duplicates(cars)]) ({ cars, aliases } = applyMerges(cars, aliases, step()))
  return evaluate(expected, verdicts, (v) => (v.primaryCar ? resolveKey(aliases, v.primaryCar.clusterKey) : null))
}
const sheet = (...shots: Raw[]): string => JSON.stringify({ shots })

describe('еталонні випадки', () => {
  it('дві темні BMW: різні назви однієї машини зводяться, різні кузови не зливаються', () => {
    const expected = [1, 2, 3, 4].map((id) => good(id, 'G80')).concat([5, 6, 7].map((id) => good(id, 'F82')))
    const responses = [
      sheet(raw(1, car('bmw_m3_g80_black', 'BMW M3 G80', 'black')), raw(2, car('bmw_g80', 'BMW G80', '')), raw(5, car('bmw_m4_f82_black', 'BMW M4 F82', 'black'))),
      sheet(raw(3, car('m3_g80_black', 'M3 G80 Competition', 'black')), raw(4, car('bmw_m3_g80_black', 'BMW M3 G80', 'black')), raw(6, car('bmw_f82_black', 'BMW F82', 'black')), raw(7, car('bmw_m4_black', 'BMW M4', 'black', 0.55)))
    ]
    // Модель просить злити F82 з G80: так буває, коли обидві чорні.
    const merges = '{"merges": [{"to": "bmw_m3_g80_black", "from": ["bmw_m4_f82_black"], "label": "Чорна BMW", "model": "BMW M3 G80"}]}'
    expect(score(expected, responses, merges)).toEqual({ missed: 0, junk: 0, cars: 100 })
  })

  it('влог біля машини: різні способи сказати «це балачки»', () => {
    const c = car('audi_rs6_c8_grey', 'Audi RS6 C8', 'grey')
    const expected = [good(1, 'RS6'), good(2, 'RS6'), junk(3), junk(4), junk(5), junk(6)]
    const response = sheet(
      raw(1, c), raw('#2', c, { peopleVisible: true }),
      raw(3, c, { isTalkingOrVlog: 'true' }), raw(4, c, { shotType: 'talking_vlog' }), raw(5, c, { shotType: 'Vlog', hypeScore: '2/10' }), raw(6, c, { isTalkingOrVlog: 1, hypeScore: 3 })
    )
    expect(score(expected, [response])).toEqual({ missed: 0, junk: 0, cars: 100 })
  })

  it('дим: бали й типи словами не втрачаються', () => {
    const c = car('bmw_m3_g80_green', 'BMW M3 G80', 'dark green', '90%')
    const expected = [1, 2, 3, 4].map((id) => good(id, 'G80')).concat(junk(5))
    const response = `{'shots': [
      {"shotId": 1, "hasCar": "true", "primaryCar": ${JSON.stringify(c)}, "shotType": "drift", "hypeScore": "9/10", "qualityOk": "yes"},
      {"shotId": 2, "hasCar": True, "primaryCar": ${JSON.stringify(c)}, "shotType": "Drift Action", "hypeScore": "8.6", "qualityOk": True},
    ]}`
    const second = sheet(raw(3, c, { shotType: 'burnout', hypeScore: 9 }), raw(4, c, { hypeScore: '10' }), raw(5, c, { hypeScore: '3 of 10', qualityOk: 'no' }))
    expect(score(expected, [response, second])).toEqual({ missed: 0, junk: 0, cars: 100 })
    const parsed = [...parseVerdicts(response, [1, 2]).values(), ...parseVerdicts(second, [3]).values()]
    expect(parsed.map((v) => [v.shotType, v.hypeScore])).toEqual([['drift_action', 9], ['drift_action', 9], ['drift_action', 9]])
    expect(parsed[0]!.primaryCar!.confidence).toBe(0.9)
  })

  it('швидка нарізка: обірвана відповідь і кадри словником замість списку', () => {
    const c = car('porsche_911_992_white', 'Porsche 911 992', 'white')
    const expected = Array.from({ length: 12 }, (_, i) => good(i + 1, '992'))
    const list = expected.slice(0, 7).map((e) => raw(e.shotId, c, { shortNote: 'швидкий "проїзд"' }))
    const cut = `Ось результат:\n\`\`\`json\n${sheet(...list).slice(0, -90)}`
    const map = JSON.stringify({ shots: Object.fromEntries(expected.slice(7).map((e) => [e.shotId, { ...raw(e.shotId, c), shotId: undefined }])) })
    // Кадр, на якому відповідь обірвалась, теж рятується: машину модель уже встигла назвати.
    expect(score(expected, [cut, map])).toEqual({ missed: 0, junk: 0, cars: 100 })
  })
})

describe('звірка назв машин', () => {
  const make = (key: string, model = key.replaceAll('_', ' '), color = '') => ({ key, label: key, model, color })
  it('різні кузови й марки', () => {
    expect(differ(make('bmw_m3_g80'), make('bmw_m4_f82'))).toBe(true)
    expect(differ(make('audi_rs6_c7'), make('audi_rs6_c8'))).toBe(true)
    expect(differ(make('mercedes_g63'), make('bmw_g80'))).toBe(true)
    expect(differ(make('porsche_911_991'), make('porsche_911_992'))).toBe(true)
    expect(differ(make('bmw_m3'), make('m3_g80_black'))).toBe(false)
  })
  it('коли кандидатів двоє, не вгадує', () => {
    const merges = duplicates([make('bmw_m3_g80_black', 'BMW M3 G80', 'black'), make('bmw_m3_f80_black', 'BMW M3 F80', 'black'), make('bmw_m3_black', 'BMW M3', 'black')])
    expect(merges).toEqual([])
  })
  it('різний колір означає різні машини, невідомий колір не заважає', () => {
    const cars = [make('bmw_m3_g80_black', 'BMW M3 G80', 'black'), make('bmw_m3_g80_green', 'BMW M3 G80', 'green'), make('bmw_g80', 'BMW G80')]
    expect(duplicates(cars)).toEqual([])
    expect(duplicates([cars[0]!, cars[2]!])).toEqual([{ to: 'bmw_m3_g80_black', from: ['bmw_g80'] }])
  })
  it('темні BMW без назви моделі лишаються окремо', () => {
    expect(duplicates([make('bmw_black', 'BMW', 'black'), make('bmw_m3_g80_black', 'BMW M3 G80', 'black')])).toEqual([])
  })
})

describe('метрики', () => {
  const v = (key: string | null, over: Partial<Verdict> = {}): Verdict => ({ ...parseVerdicts(sheet(raw(1, key ? car(key, key, '') : null)), [1]).get(1)!, ...over })
  const keyOf = (x: Verdict): string | null => x.primaryCar?.clusterKey ?? null
  it('пропущене, сміття і групи рахуються окремо', () => {
    const expected = [good(1, 'a'), good(2, 'a'), good(3, 'b'), good(4, 'b'), junk(5), junk(6)]
    const verdicts = new Map([[1, v('x')], [2, v('x', { hypeScore: 3 })], [3, v('x')], [4, v('y')], [5, v('x')], [6, v('x', { isTalkingOrVlog: true })]])
    expect(evaluate(expected, verdicts, keyOf)).toEqual({ missed: 25, junk: 25, cars: 75 })
    expect(evaluate([], verdicts, keyOf)).toEqual({ missed: null, junk: null, cars: null })
  })
  it('еталон береться з позначок людини, викинуте без причини нічого не означає', () => {
    const shot = (id: number, over: Partial<Shot>): Shot => ({ id, startMs: 0, endMs: 1, loudnessDb: 0, peakDb: 0, isSilent: false, lowBandRatio: 0, motionScore: 0, blank: false, keyframes: 1, sheetIndex: 0, verdict: v('g80'), review: null, manualKey: null, mark: null, ...over })
    const analysis = {
      aliases: {}, params: DEFAULT_PARAMS,
      shots: [
        shot(1, { mark: { kind: 'top', reason: null } }), shot(2, { mark: { kind: 'dropped', reason: 'blurry' } }), shot(3, { mark: { kind: 'dropped', reason: null } }),
        shot(4, { mark: { kind: 'dropped', reason: 'wrong_car' } }), shot(5, { manualKey: 'f82' }), shot(6, {})
      ]
    } as unknown as Analysis
    expect(expectedFrom(analysis)).toEqual([{ shotId: 1, good: true, car: 'g80' }, { shotId: 2, good: false, car: null }, { shotId: 5, good: null, car: 'f82' }])
  })
})
