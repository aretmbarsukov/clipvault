import { describe, expect, it } from 'vitest'
import { bitrateMbps, DEFAULT_EXPORT, exportPlan, exportWarnings, frameCounts, slotSeconds, slowMotion, syncSlots, upscaleFactor, type EdlSlot, type ExportOptions } from '@shared/edl'

const slot = (sourceStart: number, sourceEnd: number, patch: Partial<EdlSlot> = {}): EdlSlot => ({ id: `s/${sourceStart}`, sourceId: 's', clipId: String(sourceStart), videoId: 'v', sourceStart, sourceEnd, speed: 1, enabled: true, ...patch })
const options = (patch: Partial<ExportOptions> = {}): ExportOptions => ({ ...DEFAULT_EXPORT, ...patch })
const UHD = { width: 3840, height: 2160, fps: 59.94 }
const QHD = { width: 2560, height: 1440, fps: 60 }
const FHD = { width: 1920, height: 1080, fps: 30 }
const VERTICAL = { width: 1080, height: 1920, fps: 60 }

describe('EDL у секундах', () => {
  it('та сама склейка за 30 і 60 fps має однакову тривалість, лише кадрів удвічі більше', () => {
    const slots = [slot(10.033, 11.2), slot(50.5, 52.017), slot(7, 7.333)]
    const at30 = frameCounts(slots, 30)
    const at60 = frameCounts(slots, 60)
    const total = (counts: number[], fps: number): number => counts.reduce((a, b) => a + b, 0) / fps
    expect(Math.abs(total(at30, 30) - 3.017)).toBeLessThan(1 / 30)
    expect(Math.abs(total(at60, 60) - 3.017)).toBeLessThan(1 / 60)
  })
  it('округлення не накопичується: сотий кліп стоїть там, де треба', () => {
    const slots = Array.from({ length: 100 }, (_, i) => slot(i, i + 0.51))
    expect(frameCounts(slots, 30).reduce((a, b) => a + b, 0)).toBe(1530)
  })
  it('сповільнення 0,5× подвоює час слота', () => {
    expect(slotSeconds(slot(1, 2, { speed: 0.5 }))).toBe(2)
    expect(frameCounts([slot(1, 2, { speed: 0.5 })], 60)).toEqual([120])
  })
  it('нові готові кліпи стають у кінець, порядок і правки лишаються, зниклі йдуть', () => {
    const clip = (id: string, startMs: number, fileName: string | null = 'x.mp4', orphan = false) => ({ id, startMs, endMs: startMs + 1000, fileName, orphan })
    const sources = (...clips: ReturnType<typeof clip>[]) => [{ id: 's', videoId: 'v', clips }]
    const first = syncSlots([], sources(clip('a', 0), clip('b', 5000), clip('c', 9000, null), clip('d', 12_000, 'd.mp4', true)))
    expect(first.map((s) => [s.clipId, s.sourceStart, s.sourceEnd])).toEqual([['a', 0, 1], ['b', 5, 6]])
    const edited = [{ ...first[1]!, sourceStart: 4.7, speed: 0.5 as const }, { ...first[0]!, enabled: false }]
    expect(syncSlots(edited, sources(clip('a', 0), clip('b', 5000, null), clip('c', 9000)))).toEqual([...edited, expect.objectContaining({ clipId: 'c', enabled: true })])
    expect(syncSlots(edited, sources(clip('a', 0))).map((s) => s.clipId)).toEqual(['a'])
  })
})

describe('розмір і fps рендеру', () => {
  it.each([
    ['1080', '9:16', [1080, 1920]],
    ['1440', '9:16', [1440, 2560]],
    ['2160', '9:16', [2160, 3840]],
    ['1080', '16:9', [1920, 1080]],
    ['1440', '16:9', [2560, 1440]],
    ['2160', '16:9', [3840, 2160]]
  ] as const)('%sp %s', (size, aspect, [width, height]) => {
    expect(exportPlan(options({ size, aspect }), [UHD])).toMatchObject({ width, height })
  })
  it('авто fps: 60, якщо є хоч одне швидке джерело, інакше 30, а кіно лишає свої 24 і 25', () => {
    expect(exportPlan(options({ fps: 'auto' }), [FHD, UHD]).fps).toBe(60)
    expect(exportPlan(options({ fps: 'auto' }), [FHD]).fps).toBe(30)
    expect(exportPlan(options({ fps: 'auto' }), [{ ...FHD, fps: 23.98 }]).fps).toBe(24)
    expect(exportPlan(options({ fps: 'auto' }), [{ ...FHD, fps: 25 }, FHD]).fps).toBe(30)
    expect(exportPlan(options({ fps: '30' }), [UHD]).fps).toBe(30)
  })
  it('«Як у вихідниках» бере найбільший розмір без розтягування', () => {
    expect(exportPlan(options({ size: 'source', aspect: '16:9' }), [QHD, FHD]).height).toBe(1440)
    // Із 2160p горизонтального на 9:16 припадає лише 1215×2160 справжніх пікселів.
    expect(exportPlan(options({ size: 'source', aspect: '9:16' }), [UHD]).width).toBe(1080)
    expect(exportPlan(options({ size: 'source', aspect: '9:16' }), [VERTICAL]).width).toBe(1080)
    expect(exportPlan(options({ size: 'source', aspect: '16:9' }), [{ width: 1280, height: 720, fps: 30 }]).height).toBe(1080)
  })
  it('рахує, у скільки разів довелося б розтягнути кадр', () => {
    expect(upscaleFactor(UHD, { width: 1080, height: 1920, fit: 'crop' })).toBeCloseTo(0.889, 2)
    expect(upscaleFactor(FHD, { width: 1080, height: 1920, fit: 'crop' })).toBeCloseTo(1.778, 2)
    expect(upscaleFactor(FHD, { width: 1080, height: 1920, fit: 'blur' })).toBeCloseTo(0.5625, 3)
    expect(upscaleFactor(FHD, { width: 3840, height: 2160, fit: 'crop' })).toBe(2)
  })
  it('бітрейт: оптимум TikTok у межах ТЗ, власне значення обмежене', () => {
    const at = (tier: number, fps: number): number => bitrateMbps(options(), tier, fps)
    for (const fps of [30, 60]) {
      expect(at(1080, fps)).toBeGreaterThanOrEqual(18)
      expect(at(1080, fps)).toBeLessThanOrEqual(25)
      expect(at(1440, fps)).toBeGreaterThanOrEqual(30)
      expect(at(1440, fps)).toBeLessThanOrEqual(40)
      expect(at(2160, fps)).toBeGreaterThanOrEqual(45)
      expect(at(2160, fps)).toBeLessThanOrEqual(65)
    }
    expect(bitrateMbps(options({ bitrate: 'high' }), 1080, 60)).toBeGreaterThan(25)
    expect(bitrateMbps(options({ bitrate: 'custom', customMbps: 42 }), 1080, 60)).toBe(42)
    expect(bitrateMbps(options({ bitrate: 'custom', customMbps: 9999 }), 1080, 60)).toBe(200)
  })
})

describe('чесні попередження рендеру', () => {
  const warn = (patch: Partial<ExportOptions>, sources: { width: number; height: number; fps: number }[], slots = sources.map(() => slot(0, 1))) => {
    const o = options(patch)
    return exportWarnings(exportPlan(o, sources), o, slots.map((s, i) => ({ slot: s, media: sources[i]! })))
  }
  it('апскейл без нових деталей', () => {
    expect(warn({ size: '2160', aspect: '16:9', fps: '30' }, [FHD])).toEqual(['Експорт більший за вихідники (1080p): це розтягування без нових деталей'])
    expect(warn({ size: '1080', aspect: '16:9', fps: '30' }, [FHD])).toEqual([])
  })
  it('вертикальна обрізка горизонтального 1080p: пояснює, чому варто взяти 2160p', () => {
    expect(warn({ size: '1080', aspect: '9:16', fps: '30' }, [FHD])).toEqual(['Після обрізки 9:16 від 1080p лишається 608×1080 пікселів. Для різкого кадру скачайте 2160p'])
    expect(warn({ size: '1080', aspect: '9:16', fps: '60' }, [UHD])).toEqual([])
  })
  it('сповільнення за різних fps', () => {
    expect([slowMotion(60, 30, 0.5), slowMotion(59.94, 60, 0.5), slowMotion(30, 60, 0.5), slowMotion(30, 30, 0.5), slowMotion(30, 60, 1)]).toEqual(['smooth', 'fair', 'choppy', 'choppy', 'smooth'])
    const slow = [slot(0, 1, { speed: 0.5 })]
    expect(warn({ fps: '60', aspect: '16:9' }, [FHD], slow)).toEqual(['Сповільнених кліпів із рваним рухом: 1. Їхнє джерело має лише 30 fps, зніміть 0,5× або скачайте 60 fps'])
    expect(warn({ fps: '60', aspect: '16:9' }, [UHD], slow)).toEqual(['Сповільнення 0,5× у 60 fps дає 30 різних кадрів на секунду. Плавніше буде в 30 fps'])
    expect(warn({ fps: '30', aspect: '16:9' }, [UHD], slow)).toEqual([])
  })
})
