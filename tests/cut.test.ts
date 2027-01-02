import { describe, expect, it } from 'vitest'
import { DEFAULT_PARAMS, type Analysis, type Mark, type Shot, type Verdict } from '../src/shared/ai'
import { DEFAULT_FILTER, filterMoments } from '../src/shared/ai-filter'
import { approvedClips, buildCut, cutItems, cutSummary, neighbour, playWindow, soundBadge, trimmed } from '../src/shared/cut'
import { CONTEXT_MS, Reel, type Deck, type ReelState } from '../src/renderer/src/lib/reel'

const verdict = (key: string, over: Partial<Verdict> = {}): Verdict => ({
  hasCar: true, isTalkingOrVlog: false, peopleVisible: false, carCount: 1, primaryCar: { clusterKey: key, label: key, makeModelGuess: key, color: '', confidence: 0.9 },
  allVisibleCars: [], shotType: 'rolling', angle: 'side', hypeScore: 7, qualityOk: true, shortNote: '', ...over
})
const shot = (id: number, key: string, over: Partial<Shot> = {}, v: Partial<Verdict> = {}): Shot => ({
  id, startMs: (id - 1) * 4000, endMs: id * 4000, loudnessDb: -25, peakDb: -12, isSilent: false, lowBandRatio: 0.5, motionScore: 30, blank: false, keyframes: 1, sheetIndex: 0,
  verdict: verdict(key, v), review: null, manualKey: null, mark: null, ...over
})
const DROPPED: Mark = { kind: 'dropped', reason: null }
const make = (shots: Shot[]): Analysis => {
  const analysis: Analysis = {
    version: 1, videoId: 'dQw4w9WgXcQ', params: DEFAULT_PARAMS, durationMs: shots.length * 4000, vertical: false, hasAudio: true, shots, sheets: 1, doneSheets: [0],
    cars: [{ key: 'g80', label: 'Чорна BMW M3 G80', model: 'BMW M3 G80', color: 'black' }, { key: 'rs6', label: 'Сіра Audi RS6', model: 'Audi RS6', color: 'grey' }],
    aliases: {}, merged: true, reviewed: [], finished: true, cut: null, proxy: null
  }
  return { ...analysis, cut: buildCut(filterMoments(analysis, DEFAULT_FILTER), null) }
}
const dropped = (analysis: Analysis, ...ids: number[]): Analysis => ({ ...analysis, shots: analysis.shots.map((s) => (ids.includes(s.id) ? { ...s, mark: DROPPED } : s)) })

describe('чорнова нарізка', () => {
  const base = make([shot(1, 'g80'), shot(2, 'rs6', {}, { hypeScore: 9 }), shot(3, 'g80'), shot(4, 'rs6', {}, { hypeScore: 4 }), shot(5, 'g80', {}, { hypeScore: 8 })])
  const order = (a: Analysis, sort: 'time' | 'hype' | 'car'): string[] => cutItems(a, sort).map((i) => i.id)

  it('сортування: за відео, за балом, за машинами', () => {
    expect(order(base, 'time')).toEqual(['1', '2', '3', '4', '5'])
    expect(order(base, 'hype')).toEqual(['2', '5', '1', '3', '4'])
    expect(order(base, 'car')).toEqual(['1', '3', '5', '2', '4'])
  })

  it('сусідній кліп пропускає викинуті з обох боків', () => {
    const items = cutItems(dropped(base, 1, 3, 4), 'time')
    expect(neighbour(items, null, 1)!.id).toBe('2')
    expect(neighbour(items, '2', 1)!.id).toBe('5')
    expect(neighbour(items, '5', -1)!.id).toBe('2')
    expect(neighbour(items, '5', 1)).toBeNull()
    // Кліп щойно викинули: далі йдемо з його місця, а не з початку.
    expect(neighbour(items, '3', 1)!.id).toBe('5')
  })

  it('запас ±3 с не виходить за межі відео', () => {
    expect(playWindow({ startMs: 1000, endMs: 5000 }, 3000, 6500)).toEqual({ startMs: 0, endMs: 6500 })
    expect(playWindow({ startMs: 1000, endMs: 5000 }, 0, 6500)).toEqual({ startMs: 1000, endMs: 5000 })
  })

  it('підгін меж: крок 0,1 с, кліп не зникає й не вилазить за відео', () => {
    const clip = { startMs: 1000, endMs: 3000 }
    expect(trimmed(clip, 'start', 500, 9000)).toEqual({ startMs: 500, endMs: 3000 })
    expect(trimmed(clip, 'start', -500, 9000)).toEqual({ startMs: 0, endMs: 3000 })
    expect(trimmed(clip, 'end', 12_000, 9000)).toEqual({ startMs: 1000, endMs: 9000 })
    expect(trimmed(clip, 'end', 0, 9000)).toEqual({ startMs: 1000, endMs: 1300 })
    expect(trimmed(clip, 'start', 1010, 9000)).toBeNull()
    expect(trimmed({ startMs: 0, endMs: 3000 }, 'start', -500, 9000)).toBeNull()
  })

  it('підсумок рахує лише залишене', () => {
    expect(cutSummary(cutItems(base, 'time'))).toEqual({ count: 5, totalMs: 5 * 3600, cars: 2 })
    expect(cutSummary(cutItems(dropped(base, 2, 4), 'time'))).toEqual({ count: 3, totalMs: 3 * 3600, cars: 1 })
  })

  it('ручні межі переживають зміну фільтра', () => {
    const cut = { ...base.cut!, trims: { '2': { startMs: 3000, endMs: 9000 } } }
    const next = buildCut(filterMoments(base, { ...DEFAULT_FILTER, car: 'rs6' }), cut)
    expect(next.clips).toEqual([{ id: '2', shotIds: [2], startMs: 3000, endMs: 9000 }, { id: '4', shotIds: [4], startMs: 12_200, endMs: 15_800 }])
  })

  it('на скачування йдуть лише залишені, наявні таймкоди не дублюються', () => {
    const { ids, lines } = approvedClips(dropped(base, 3), '00:00.2-00:03.8 мій\n')
    expect(ids).toEqual(['200-3800', '4200-7800', '12200-15800', '16200-19800'])
    expect(lines).toEqual(['00:04.2-00:07.8 rs6_01_rolling', '00:12.2-00:15.8 rs6_02_rolling', '00:16.2-00:19.8 m3_g80_01_rolling'])
  })

  it('об’єднаний відрізок викинуто лише тоді, коли викинуто всі його сцени', () => {
    const joined = { ...base, cut: buildCut(filterMoments(make([shot(1, 'g80'), shot(2, 'g80')]), { ...DEFAULT_FILTER, join: true }), null) }
    expect(cutItems(dropped(joined, 1), 'time')[0]!.mark).toBeNull()
    expect(cutItems(dropped(joined, 1, 2), 'time')[0]!.mark).toEqual(DROPPED)
  })

  it('бейдж звуку', () => {
    expect(soundBadge(shot(1, 'g80', { isSilent: true }), false)).toBe('quiet')
    expect(soundBadge(shot(1, 'g80', {}, { shotType: 'exhaust_rev' }), false)).toBe('exhaust')
    expect(soundBadge(shot(1, 'g80', { lowBandRatio: 0.2 }), true)).toBe('speech')
    expect(soundBadge(shot(1, 'g80', { lowBandRatio: 0.8 }), true)).toBe('exhaust')
    expect(soundBadge(shot(1, 'g80'), false)).toBeNull()
  })
})

describe('чорновий ролик', () => {
  class FakeDeck implements Deck {
    currentTime = 0
    ended = false
    paused = true
    played: number[] = []
    async play(): Promise<void> {
      this.paused = false
      this.played.push(this.currentTime)
    }
    pause(): void {
      this.paused = true
    }
  }
  const open = (analysis: Analysis) => {
    const decks: [FakeDeck, FakeDeck] = [new FakeDeck(), new FakeDeck()]
    const states: ReelState[] = []
    const reel = new Reel(decks, (state) => states.push(state))
    reel.setItems(cutItems(analysis, 'time'), analysis.durationMs)
    const front = (): FakeDeck => decks[reel.state().deck]
    const back = (): FakeDeck => decks[reel.state().deck === 0 ? 1 : 0]
    /** Дограє поточний кліп до кінця вікна. */
    const finish = (endMs: number): void => {
      front().currentTime = endMs / 1000 - 0.05
      reel.tick()
      front().currentTime = endMs / 1000
      reel.tick()
    }
    return { reel, decks, states, front, back, finish }
  }
  const data = make([shot(1, 'g80'), shot(2, 'rs6'), shot(3, 'g80'), shot(4, 'rs6')])

  it('грає кліпи підряд, наступний уже чекає на своєму початку в другому плеєрі', () => {
    const { reel, front, back, finish } = open(data)
    reel.playAll()
    expect([reel.state().id, front().currentTime, back().currentTime]).toEqual(['1', 0.2, 4.2])
    const waiting = back()
    finish(3800)
    expect([reel.state().id, front() === waiting, front().paused, back().paused]).toEqual(['2', true, false, true])
    expect(back().currentTime).toBe(8.2)
    finish(7800)
    finish(11_800)
    expect(reel.state().id).toBe('4')
    finish(15_800)
    expect(reel.state()).toMatchObject({ id: '4', playing: false, auto: false })
    expect(front().paused).toBe(true)
  })

  it('пропускає викинуті кліпи, навіть якщо викинули вже під час перегляду', () => {
    const { reel, front, finish } = open(dropped(data, 2))
    reel.playAll()
    finish(3800)
    expect([reel.state().id, front().currentTime]).toEqual(['3', 8.2])
    const again = open(data)
    again.reel.playAll()
    again.reel.setItems(cutItems(dropped(data, 2, 3), 'time'), data.durationMs)
    expect(again.back().currentTime).toBe(12.2)
    again.finish(3800)
    expect(again.reel.state().id).toBe('4')
  })

  it('із запасом ±3 с починає раніше й закінчує пізніше', () => {
    const { reel, front, back, finish } = open(data)
    reel.setContext(CONTEXT_MS)
    reel.playAll()
    expect([front().currentTime, back().currentTime]).toEqual([0, 1.2])
    finish(3800)
    expect(reel.state().id).toBe('1')
    finish(6800)
    expect(reel.state().id).toBe('2')
  })

  it('один кліп зупиняється на своєму кінці, пробіл грає його знову', () => {
    const { reel, front, finish } = open(data)
    reel.select('3')
    finish(11_800)
    expect(reel.state()).toMatchObject({ id: '3', playing: false })
    reel.toggle()
    expect([reel.state().playing, front().currentTime]).toEqual([true, 8.2])
  })

  it('нові межі діють одразу, не перериваючи відтворення', () => {
    const { reel, front } = open(data)
    reel.select('2')
    front().currentTime = 7
    const longer = { ...data, cut: { ...data.cut!, clips: data.cut!.clips.map((c) => (c.id === '2' ? { ...c, endMs: 9000 } : c)) } }
    reel.setItems(cutItems(longer, 'time'), data.durationMs)
    expect(front().currentTime).toBe(7)
    front().currentTime = 8.5
    reel.tick()
    expect(reel.state().playing).toBe(true)
    front().currentTime = 9
    reel.tick()
    expect(reel.state().playing).toBe(false)
  })

  it('наступний і попередній, порожня нарізка нічого не ламає', () => {
    const { reel } = open(data)
    reel.select('2', false)
    expect(reel.step(1)).toBe(true)
    expect(reel.step(-1)).toBe(true)
    expect(reel.state()).toMatchObject({ id: '2', playing: false })
    const empty = open(dropped(data, 1, 2, 3, 4)).reel
    empty.playAll()
    empty.toggle()
    expect(empty.step(1)).toBe(false)
    expect(empty.state().id).toBeNull()
  })
})
