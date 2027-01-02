import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MAX_EXAMPLES, MAX_RULES, type AiMemory, type MemoryExample } from '../src/shared/ai'
import { MemoryStore, pickExamples } from '../src/main/ai/memory'
import { lesson, memoryBlock } from '../src/main/ai/prompts'

const JPEG = `/9j/${'A'.repeat(40)}`
const example = (n: number, over: Partial<MemoryExample> = {}): MemoryExample => ({
  id: `dQw4w9WgXcQ-${n}-mark`, at: n, videoId: 'dQw4w9WgXcQ', shotId: n, kind: 'dropped', reason: 'vlog', aiCar: 'BMW M4 F82', shotType: 'static_beauty', angle: 'front', hypeScore: 7, note: 'стоїть біля авто', car: '', crop: null, ...over
})

let dir: string
let path: string
const errors: Error[] = []
const open = async (): Promise<{ store: MemoryStore; recovered: boolean; events: AiMemory[] }> => {
  const events: AiMemory[] = []
  const store = new MemoryStore({ path, emit: (memory) => events.push(memory), onError: (e) => errors.push(e) })
  return { store, events, recovered: (await store.load()).recovered }
}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cv-memory-'))
  path = join(dir, 'ai_feedback.json')
})
afterEach(() => rm(dir, { recursive: true, force: true }))

describe('ai_feedback.json', () => {
  it('правила й приклади зберігаються між запусками', async () => {
    const { store, events } = await open()
    store.saveRule({ id: null, text: '  Люблю короткі   плани дисків ', enabled: true })
    store.put(example(1, { crop: JPEG }))
    expect(events).toHaveLength(2)
    await store.flush()
    const again = (await open()).store
    expect(again.state().rules).toMatchObject([{ text: 'Люблю короткі плани дисків', enabled: true }])
    expect(again.state().examples).toEqual([example(1, { crop: JPEG })])
    again.saveRule({ id: again.state().rules[0]!.id, text: 'Люблю диски', enabled: false })
    expect(again.state().rules).toMatchObject([{ text: 'Люблю диски', enabled: false }])
  })

  it('тримає лише найсвіжіші приклади, повторна оцінка кадру замінює попередню', async () => {
    const { store } = await open()
    for (let n = 1; n <= MAX_EXAMPLES + 5; n++) store.put(example(n))
    expect(store.state().examples).toHaveLength(MAX_EXAMPLES)
    expect(store.state().examples[0]!.shotId).toBe(MAX_EXAMPLES + 5)
    expect(store.state().examples.at(-1)!.shotId).toBe(6)
    store.put(example(10, { at: 999, reason: 'boring' }))
    expect(store.state().examples).toHaveLength(MAX_EXAMPLES)
    expect(store.state().examples[0]).toMatchObject({ shotId: 10, reason: 'boring' })
  })

  it('порожнє, повторне й зайве правило не приймає', async () => {
    const { store } = await open()
    expect(() => store.saveRule({ id: null, text: '   ', enabled: true })).toThrow('Впишіть правило')
    for (let n = 0; n < MAX_RULES; n++) store.saveRule({ id: null, text: `правило ${n}`, enabled: true })
    expect(() => store.saveRule({ id: null, text: 'Правило 3', enabled: true })).toThrow('Таке правило вже є')
    expect(() => store.saveRule({ id: null, text: 'ще одне', enabled: true })).toThrow(`Правил уже ${MAX_RULES}`)
  })

  it('битий файл: не падає, зберігає його копію й починає з чистого стану', async () => {
    await writeFile(path, '{"rules": [{"id": "a", "te')
    const { store, recovered } = await open()
    expect(recovered).toBe(true)
    expect(store.state()).toEqual({ enabled: true, rules: [], examples: [] })
    const saved = (await readdir(dir)).find((n) => n.includes('.corrupt-'))!
    expect(await readFile(join(dir, saved), 'utf8')).toContain('"te')
    store.saveRule({ id: null, text: 'нове', enabled: true })
    await store.flush()
    expect((await open()).store.state().rules).toHaveLength(1)
  })

  it('зіпсований запис не тягне за собою решту', async () => {
    await writeFile(path, JSON.stringify({ rules: [{ id: 'a', text: 'добре' }, { id: '../x', text: 'погано' }, 5], examples: [example(1), { id: 'b', kind: 'хтозна' }, example(2, { crop: 'https://x/y.png' })] }))
    const { store } = await open()
    expect(store.state().rules).toEqual([{ id: 'a', text: 'добре', enabled: true }])
    expect(store.state().examples).toEqual([example(2), example(1)])
  })

  it('експорт та імпорт: додає нове, не дублює наявне', async () => {
    const { store } = await open()
    store.saveRule({ id: null, text: 'Без оператора в кадрі', enabled: true })
    store.put(example(1, { crop: JPEG }))
    const file = store.export()
    expect(store.import(file)).toBe(0)
    path = join(dir, 'other.json')
    const other = (await open()).store
    other.saveRule({ id: null, text: 'без оператора В КАДРІ', enabled: true })
    expect(other.import(`\uFEFF${file}`)).toBe(1)
    expect(other.state().rules).toHaveLength(1)
    expect(other.state().examples[0]!.crop).toBe(JPEG)
    expect(() => other.import('не json')).toThrow('немає пам’яті ШІ')
    expect(() => other.import('{"projects": []}')).toThrow('немає пам’яті ШІ')
  })
})

describe('пам’ять у запиті', () => {
  const memory: AiMemory = {
    enabled: true,
    rules: [{ id: 'r1', text: 'Не бери кадри, де машину перекриває оператор', enabled: true }, { id: 'r2', text: 'вимкнене правило', enabled: false }],
    examples: [
      ...[9, 8, 7, 6, 5, 4].map((n) => example(n)),
      example(3, { id: 'x-3-car', kind: 'car', reason: null, aiCar: 'BMW M4 F82', car: 'BMW M3 G80', crop: JPEG }),
      example(2, { kind: 'top', reason: null, aiCar: 'Audi RS6 C8', shotType: 'drift_action' })
    ]
  }

  it('обирає до шести різних прикладів, спершу про машини з цього відео', () => {
    const picked = pickExamples(memory, ['Чорна BMW M3 G80'])
    expect(picked).toHaveLength(6)
    expect(picked[0]!.kind).toBe('car')
    expect(picked.some((e) => e.kind === 'top')).toBe(true)
    expect(pickExamples(memory, ['Audi RS6 C8'])[0]!.kind).toBe('top')
  })

  it('системний промпт: підручник, увімкнені правила, виправлення', () => {
    const { system, images } = lesson(memory, [{ key: 'g80', label: 'Чорна BMW M3 G80', model: 'BMW M3 G80', color: 'black' }])
    for (const text of ['G82', 'hypeScore', 'PERSONAL PREFERENCES AND PAST MISTAKES', 'перекриває оператор', 'You named a car "BMW M4 F82"', 'but it was "BMW M3 G80"', 'The user loved', 'isTalkingOrVlog true']) expect(system).toContain(text)
    expect(system).not.toContain('вимкнене правило')
    expect(images).toHaveLength(1)
    expect(images[0]!.label).toContain('this is "BMW M3 G80"')
    expect(images[0]!.data.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]))
  })

  it('вимкнена або порожня пам’ять нічого не додає', () => {
    expect(memoryBlock({ ...memory, enabled: false }, memory.examples)).toBe('')
    const off = lesson({ ...memory, enabled: false }, [])
    expect(off.system).not.toContain('PERSONAL')
    expect(off.images).toEqual([])
    expect(memoryBlock({ enabled: true, rules: [], examples: [] }, [])).toBe('')
  })

  it('навіть повна пам’ять не роздуває запит', () => {
    const full: AiMemory = {
      enabled: true,
      rules: Array.from({ length: MAX_RULES }, (_, i) => ({ id: `r${i}`, text: 'д'.repeat(200), enabled: true })),
      examples: Array.from({ length: MAX_EXAMPLES }, (_, i) => example(i, { note: 'н'.repeat(80) }))
    }
    expect(memoryBlock(full, pickExamples(full, [])).length).toBeLessThanOrEqual(4500)
    expect(lesson(full, []).system.length).toBeLessThan(13_000)
  })

  it('приклади з кадрів, які зараз перевіряють, можна вилучити', () => {
    expect(lesson(memory, [], new Set(['x-3-car'])).system).not.toContain('but it was')
  })
})
