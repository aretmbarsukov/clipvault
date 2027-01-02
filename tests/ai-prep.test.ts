import { describe, expect, it } from 'vitest'
import { badgeText, renderBadges } from '../src/main/ai/badges'
import { buildShots, frameTimes, parseMetadata, planSheets } from '../src/main/ai/scenes'

const motionLog = (frames: { t: number; mafd: number; score?: number }[]): string =>
  frames.map(({ t, mafd, score }, i) => `frame:${i} pts:${i} pts_time:${t}\nlavfi.scd.mafd=${mafd}\nlavfi.scd.score=${score ?? mafd}`).join('\n')

/** 10 кадрів за секунду, стрибки яскравості лише в заданих точках. */
const video = (seconds: number, cuts: number[], mafd = 1): string =>
  motionLog(Array.from({ length: seconds * 10 }, (_, i) => ({ t: i / 10, mafd: cuts.includes(i / 10) ? 40 : mafd })))
const light = (seconds: number, spread: (t: number) => number): string =>
  Array.from({ length: seconds * 2 }, (_, i) => `frame:${i} pts:${i} pts_time:${i / 2}\nlavfi.signalstats.YLOW=16\nlavfi.signalstats.YHIGH=${16 + spread(i / 2)}`).join('\n')
const audio = (seconds: number, rms: (t: number) => number | '-inf', peak = rms): string =>
  Array.from({ length: seconds * 5 }, (_, i) => `frame:${i} pts:${i} pts_time:${i / 5}\nlavfi.astats.Overall.Peak_level=${peak(i / 5)}\nlavfi.astats.Overall.RMS_level=${rms(i / 5)}`).join('\n')

const build = (over: Partial<Parameters<typeof buildShots>[0]> = {}) =>
  buildShots({ motion: video(20, [5, 12]), light: light(20, () => 150), audio: null, durationMs: 20_000, fps: 10, threshold: 10, ...over })

describe('розбір виводу ffmpeg', () => {
  it('читає час і значення кожного кадру, -inf стає null', () => {
    expect(parseMetadata('frame:3    pts:9600    pts_time:0.6\nlavfi.a.RMS_level=-inf\nlavfi.a.Peak_level=-3.5\n')).toEqual([{ time: 0.6, RMS_level: null, Peak_level: -3.5 }])
  })

  it('ділить відео на сцени за порогом', () => {
    expect(build().map((s) => [s.startMs, s.endMs])).toEqual([[0, 5000], [5000, 12_000], [12_000, 20_000]])
  })

  it('відкидає уламки, коротші за 0,6 с', () => {
    expect(build({ motion: video(20, [5, 5.3, 12]) }).map((s) => [s.startMs, s.endMs])).toEqual([[0, 5000], [5300, 12_000], [12_000, 20_000]])
  })

  it('спалах фар не ділить план навпіл, а короткий уламок між різними планами ділить', () => {
    const averages = (after: number): string => Array.from({ length: 40 }, (_, i) => `frame:${i} pts:${i} pts_time:${i / 2}\nlavfi.signalstats.YLOW=16\nlavfi.signalstats.YHIGH=160\nlavfi.signalstats.YAVG=${i / 2 < 12 ? 40 : after}\nlavfi.signalstats.UAVG=128\nlavfi.signalstats.VAVG=126`).join('\n')
    const motion = video(20, [5, 12, 12.1])
    expect(build({ motion, light: averages(42) }).map((s) => [s.startMs, s.endMs])).toEqual([[0, 5000], [5000, 20_000]])
    expect(build({ motion, light: averages(70) }).map((s) => [s.startMs, s.endMs])).toEqual([[0, 5000], [5000, 12_000], [12_100, 20_000]])
  })

  it('відео без склейок лишається придатним: довгий план ділиться на частини', () => {
    const shots = build({ motion: video(60, []), light: light(60, () => 150), durationMs: 60_000 })
    expect(shots.length).toBeGreaterThan(1)
    expect(shots.every((s) => s.endMs - s.startMs <= 24_000)).toBe(true)
    expect(shots.at(-1)!.endMs).toBe(60_000)
  })

  it('номери сцен ідуть поспіль від 1', () => {
    expect(build().map((s) => s.id)).toEqual([1, 2, 3])
  })

  it('стрибок на самій склейці не робить спокійну сцену динамічною', () => {
    const [still, moving] = build({ motion: motionLog(Array.from({ length: 100 }, (_, i) => ({ t: i / 10, mafd: i === 50 ? 60 : i < 50 ? 0.1 : 4 }))), durationMs: 10_000 })
    expect(still!.motionScore).toBeLessThan(5)
    expect(moving!.motionScore).toBeGreaterThan(still!.motionScore * 5)
    expect(moving!.motionScore).toBeLessThan(40)
  })

  it('чорна сцена позначається, темна нічна ні', () => {
    const shots = build({ light: light(20, (t) => (t < 5 ? 0 : t < 12 ? 25 : 150)) })
    expect(shots.map((s) => s.blank)).toEqual([true, false, false])
  })
})

describe('звук сцен', () => {
  it('без аудіодоріжки всі сцени тихі й без рівнів', () => {
    expect(build().every((s) => s.isSilent && s.loudnessDb === null && s.peakDb === null && s.lowBandRatio === null)).toBe(true)
  })

  it('рахує гучність, пік, тишу й частку низів', () => {
    const all = audio(20, (t) => (t < 5 ? -10 : t < 12 ? '-inf' : -25), (t) => (t < 5 ? -1 : t < 12 ? '-inf' : -15))
    const low = audio(20, (t) => (t < 5 ? -11 : t < 12 ? '-inf' : -60))
    const mid = audio(20, (t) => (t < 5 ? -31 : t < 12 ? '-inf' : -26))
    const [engine, silent, voice] = build({ audio: { all, low, mid } })
    expect(engine).toMatchObject({ loudnessDb: -10, peakDb: -1, isSilent: false })
    expect(engine!.lowBandRatio).toBeGreaterThan(0.9)
    expect(silent).toMatchObject({ isSilent: true, loudnessDb: null })
    expect(voice!.lowBandRatio).toBeLessThan(0.1)
  })
})

describe('ключові кадри й сітки', () => {
  const shot = (ms: number) => ({ startMs: 10_000, endMs: 10_000 + ms })

  it('короткій сцені один кадр, довгій два або три всередині сцени', () => {
    expect(frameTimes(shot(4000))).toEqual([12_000])
    expect(frameTimes(shot(9000))).toHaveLength(2)
    expect(frameTimes(shot(20_000))).toHaveLength(3)
    expect(frameTimes(shot(20_000)).every((t) => t > 10_000 && t < 30_000)).toBe(true)
  })

  it('кадри однієї сцени не розриваються між сітками, порожні сцени пропускаються', () => {
    const shots = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, blank: i === 0, keyframes: 3 }))
    const sheets = planSheets(shots, 16)
    expect(sheets).toEqual([[2, 3, 4, 5, 6], [7, 8, 9, 10, 11], [12]])
  })
})

describe('бейджі', () => {
  const shot = { id: 12, startMs: 754_000, endMs: 761_400, loudnessDb: -11.6 }

  it('підпис містить номер, час і гучність', () => {
    expect(badgeText(shot, 0, 1)).toBe('#12|12:34-12:41|-12DB')
    expect(badgeText({ ...shot, loudnessDb: null }, 1, 3)).toBe('#12B|12:34-12:41|--DB')
  })

  it('малює непрозорі пікселі в межах своєї плитки', () => {
    const layer = renderBadges([null, '#1|00:00-00:05|-9DB'], { cols: 2, rows: 1, tileWidth: 320, tileHeight: 180 })
    expect(layer.length).toBe(640 * 180 * 4)
    const opaque = (x: number, y: number): boolean => layer[(y * 640 + x) * 4 + 3]! > 0
    const any = (x0: number, x1: number): boolean => Array.from({ length: 180 * (x1 - x0) }, (_, i) => opaque(x0 + (i % (x1 - x0)), Math.floor(i / (x1 - x0)))).some(Boolean)
    expect(any(0, 320)).toBe(false)
    expect(any(320, 640)).toBe(true)
  })

  it('найдовший підпис влазить у плитку', () => {
    const layer = renderBadges(['#1234C|102:34-102:58|-12DB'], { cols: 1, rows: 1, tileWidth: 320, tileHeight: 180 })
    const column = (x: number): boolean => Array.from({ length: 180 }, (_, y) => layer[(y * 320 + x) * 4 + 3]! > 0).some(Boolean)
    expect(column(319)).toBe(false)
  })
})
