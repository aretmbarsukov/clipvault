import { describe, expect, it } from 'vitest'
import type { Car } from '../src/shared/ai'
import { resolveKey } from '../src/shared/ai-filter'
import { applyMerges, parseMerges, parsePhotoMatch, parseVerdicts, repairJson } from '../src/main/ai/schema'

const shot = (over: object = {}) => ({
  shotId: 3, hasCar: true, isTalkingOrVlog: false, peopleVisible: false, carCount: 1,
  primaryCar: { clusterKey: 'bmw_m3_g80_black', label: 'Чорна BMW M3 G80', makeModelGuess: 'BMW M3 G80', color: 'black', confidence: 0.9 },
  allVisibleCars: ['BMW M3 G80'], shotType: 'rolling', angle: 'rear', hypeScore: 8, qualityOk: true, shortNote: 'проліт повз камеру', ...over
})

describe('ремонт JSON', () => {
  it('чистий JSON не змінюється', () => expect(repairJson('{"a":[1,2]}')).toEqual({ a: [1, 2] }))
  it('прибирає огорожу й балачки навколо', () => expect(repairJson('Here you go:\n```json\n{"a":1}\n```\nEnjoy!')).toEqual({ a: 1 }))
  it('прибирає зайві коми', () => expect(repairJson('{"a":[1,2,],}')).toEqual({ a: [1, 2] }))
  it('кому всередині рядка не чіпає', () => expect(repairJson('{"a":"x,]",}')).toEqual({ a: 'x,]' }))
  it('з обірваної відповіді рятує завершені елементи', () =>
    expect(repairJson('{"shots":[{"shotId":1,"n":"a"},{"shotId":2,"n":"b"},{"shotId":3,"n":"обір')).toEqual({ shots: [{ shotId: 1, n: 'a' }, { shotId: 2, n: 'b' }] }))
  it('дужки всередині рядків не збивають', () => expect(repairJson('{"shots":[{"n":"a}]"},{"n":')).toEqual({ shots: [{ n: 'a}]' }] }))
  it('безнадійний текст дає null', () => {
    expect(repairJson('I cannot help with that')).toBeNull()
    expect(repairJson('')).toBeNull()
  })
})

describe('перевірка відповіді', () => {
  it('приймає об’єкт із shots і голий масив', () => {
    expect([...parseVerdicts(JSON.stringify({ shots: [shot()] }), [3]).keys()]).toEqual([3])
    expect([...parseVerdicts(JSON.stringify([shot()]), [3]).keys()]).toEqual([3])
  })
  it('відкидає номери, про які не питали, і зіпсовані елементи, решту лишає', () => {
    const found = parseVerdicts(JSON.stringify({ shots: [shot({ shotId: 99 }), { shotId: 4 }, 'сміття', shot({ shotId: '#5' })] }), [3, 4, 5])
    expect([...found.keys()]).toEqual([5])
  })
  it('виправляє дрібниці: відсотки, межі, невідомий тип', () => {
    const verdict = parseVerdicts(JSON.stringify({ shots: [shot({ hypeScore: 14, shotType: 'flying', angle: 'top', carCount: '2', primaryCar: { ...shot().primaryCar, clusterKey: 'BMW M3-G80 Black', confidence: 85 } })] }), [3]).get(3)!
    expect(verdict).toMatchObject({ hypeScore: 10, shotType: 'other', angle: 'mixed', carCount: 2, primaryCar: { clusterKey: 'bmw_m3_g80_black', confidence: 0.85 } })
  })
  it('без машини немає й групи, а talking_vlog завжди влог', () => {
    const verdict = parseVerdicts(JSON.stringify({ shots: [shot({ hasCar: false, shotType: 'talking_vlog', isTalkingOrVlog: false })] }), [3]).get(3)!
    expect(verdict).toMatchObject({ primaryCar: null, carCount: 0, isTalkingOrVlog: true })
  })
  it('порожній ключ групи складається з назви', () => {
    const verdict = parseVerdicts(JSON.stringify({ shots: [shot({ primaryCar: { ...shot().primaryCar, clusterKey: '' } })] }), [3]).get(3)!
    expect(verdict.primaryCar!.clusterKey).toBe('bmw_m3_g80_black')
  })
})

describe('злиття дублікатів', () => {
  const cars: Car[] = ['bmw_g80', 'm3_g80_black', 'audi_rs6', 'g80'].map((key) => ({ key, label: key, model: key, color: '' }))

  it('синоніми ведуть до основного ключа, його назва уточнюється', () => {
    const merged = applyMerges(cars, {}, [{ to: 'm3_g80_black', from: ['bmw_g80', 'g80'], label: 'Чорна BMW M3 G80', model: 'BMW M3 G80' }])
    expect(merged.cars.map((c) => c.key)).toEqual(['m3_g80_black', 'audi_rs6'])
    expect(merged.cars[0]).toMatchObject({ label: 'Чорна BMW M3 G80', model: 'BMW M3 G80' })
    expect(resolveKey(merged.aliases, 'bmw_g80')).toBe('m3_g80_black')
  })
  it('ланцюжок злиттів розгортається до кінця', () => {
    const first = applyMerges(cars, {}, [{ to: 'bmw_g80', from: ['g80'] }])
    const second = applyMerges(first.cars, first.aliases, [{ to: 'm3_g80_black', from: ['bmw_g80'] }])
    expect(resolveKey(second.aliases, 'g80')).toBe('m3_g80_black')
  })
  it('коло й невідомі ключі нічого не ламають', () => {
    const merged = applyMerges(cars, {}, [
      { to: 'bmw_g80', from: ['g80'] },
      { to: 'g80', from: ['bmw_g80'] },
      { to: 'ferrari', from: ['audi_rs6'] },
      { to: 'audi_rs6', from: ['audi_rs6', 'lada'] }
    ])
    expect(merged.cars.map((c) => c.key)).toEqual(['bmw_g80', 'm3_g80_black', 'audi_rs6'])
    expect(resolveKey(merged.aliases, 'bmw_g80')).toBe('bmw_g80')
    expect(resolveKey({ a: 'b', b: 'a' }, 'a')).toMatch(/a|b/)
  })
  it('читає відповідь моделі', () => {
    expect(parseMerges('```json\n{"merges":[{"to":"A B","from":["c"],"label":"L"},{"to":1}]}\n```')).toEqual([{ to: 'a_b', from: ['c'], label: 'L', model: '' }])
    expect(parseMerges('немає')).toBeNull()
  })
})

describe('пошук за фото', () => {
  it('повертає групу й кадри, лише якщо вони справді існують', () => {
    expect(parsePhotoMatch('{"clusterKey":"BMW_G80","shotIds":[1,"#2",77],"note":"ok"}', ['bmw_g80'], [1, 2])).toEqual({ key: 'bmw_g80', shotIds: [1, 2], note: 'ok' })
    expect(parsePhotoMatch('{"clusterKey":"lada","shotIds":[]}', ['bmw_g80'], [1])).toEqual({ key: null, shotIds: [], note: '' })
  })
})
