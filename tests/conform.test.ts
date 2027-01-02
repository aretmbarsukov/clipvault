import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { chooseStream, type DownloadWish, type VideoStream } from '@shared/quality'
import { containerStart, correlateAudio, FRAME_BYTES, matchFrames, PCM_RATE, resolveOrigin } from '../src/main/conform/align'
import { Conform } from '../src/main/conform/conform'
import { findCached, rangeKey, type CacheEntry, type ChunkRequest } from '../src/main/conform/cache'
import { checkSpace, estimateBytes } from '../src/main/conform/disk'
import { planRanges } from '../src/main/conform/ranges'

const clip = (startSec: number, endSec: number) => ({ startSec, endSec })

describe('план діапазонів', () => {
  it('додає 5 с запасу й не виходить за межі відео', () => {
    expect(planRanges([clip(20, 24)], 600)).toEqual({ full: false, ranges: [clip(15, 29)] })
    expect(planRanges([clip(2, 6), clip(590, 599)], 600).ranges).toEqual([clip(0, 11), clip(585, 600)])
  })
  it('зливає перетинні вікна й ті, між якими менше 8 с', () => {
    expect(planRanges([clip(20, 24), clip(30, 33)], 600).ranges).toEqual([clip(15, 38)])
    // Між вікнами 15–29 і 36.9–… лише 7,9 с.
    expect(planRanges([clip(20, 24), clip(41.9, 44)], 600).ranges).toEqual([clip(15, 49)])
    expect(planRanges([clip(20, 24), clip(42, 44)], 600).ranges).toHaveLength(2)
  })
  it('не залежить від порядку кліпів і не дублює однакові', () => {
    expect(planRanges([clip(300, 303), clip(20, 24), clip(20, 24), clip(21, 22)], 600).ranges).toEqual([clip(15, 29), clip(295, 308)])
  })
  it('понад 58% відео вигідніше взяти одним файлом', () => {
    expect(planRanges([clip(10, 60)], 100)).toEqual({ full: true, ranges: [clip(0, 100)] })
    expect(planRanges([clip(10, 50)], 100).full).toBe(false)
  })
  it('забагато окремих запитів теж означає повний файл', () => {
    const many = (count: number, step: number) => Array.from({ length: count }, (_, i) => clip(10 + i * step, 12 + i * step))
    expect(planRanges(many(14, 30), 460).full).toBe(false)
    expect(planRanges(many(15, 30), 460).full).toBe(true)
  })
  it('але двогодинний ролик заради 20 коротких кліпів не качає, а зливає найближчі', () => {
    const plan = planRanges(Array.from({ length: 20 }, (_, i) => clip(100 + i * 300 + (i % 2) * -200, 103 + i * 300 + (i % 2) * -200)), 7200)
    expect(plan.full).toBe(false)
    expect(plan.ranges.length).toBeLessThanOrEqual(14)
  })
  it('без відомої тривалості повний файл не пропонує', () => {
    expect(planRanges([clip(1, 500)], null)).toEqual({ full: false, ranges: [clip(0, 505)] })
  })
})

const stream = (patch: Partial<VideoStream> = {}): VideoStream => ({ id: '337', width: 3840, height: 2160, fps: 60, codec: 'vp9', range: 'SDR', bytes: 1000, ...patch })
const S720 = stream({ id: '298', width: 1280, height: 720, codec: 'h264', bytes: 100 })
const S1080 = stream({ id: '299', width: 1920, height: 1080, codec: 'h264', bytes: 250 })
const LADDER = [S720, S1080, stream()]
const wish = (patch: Partial<DownloadWish> = {}): DownloadWish => ({ quality: '2160', fpsCap: 'auto', color: 'sdr', ...patch })
const request = (patch: Partial<DownloadWish> = {}, more: Partial<ChunkRequest> = {}, streams = LADDER): ChunkRequest => ({
  videoId: 'v',
  wish: wish(patch),
  choice: chooseStream(streams, wish(patch), true),
  range: clip(100, 105),
  noAudio: false,
  canConvert: true,
  ...more
})
const entry = (patch: Partial<CacheEntry> = {}): CacheEntry => ({
  key: 'k', file: 'c_1.mkv', videoId: 'v', streamId: '337', width: 3840, height: 2160, fps: 60, range: 'SDR', audio: true,
  originSec: 94, startSec: 95, endSec: 110, sync: 'audio', bytes: 1, usedAt: 0, ...patch
})

describe('кеш шматків', () => {
  it('той самий шматок не качається вдруге, навіть якщо межу зсунули на 0,3 с', () => {
    expect(findCached([entry()], request())).not.toBeNull()
    expect(findCached([entry()], request({}, { range: clip(99.7, 105.3) }))).not.toBeNull()
    expect(findCached([entry()], request({}, { range: clip(94, 105) }))).toBeNull()
    expect(findCached([entry()], request({}, { range: clip(100, 110.4) }))).toBeNull()
    expect(findCached([entry({ videoId: 'інше' })], request())).toBeNull()
  })
  it('2160p підходить для 1080p, але не навпаки', () => {
    expect(findCached([entry()], request({ quality: '1080' }))).not.toBeNull()
    expect(findCached([entry({ streamId: '299', width: 1920, height: 1080 })], request())).toBeNull()
  })
  it('з кількох бере найменший достатній: його швидше декодувати', () => {
    const small = entry({ file: 'small', streamId: '299', width: 1920, height: 1080 })
    expect(findCached([entry(), small], request({ quality: '1080' }))?.file).toBe('small')
  })
  it('якщо у джерелі лише 1080p, запит 2160p бере вже скачане', () => {
    expect(findCached([entry({ streamId: '299', width: 1920, height: 1080 })], request({}, {}, [S720, S1080]))).not.toBeNull()
  })
  it('без перекодування більший файл замість меншого не підставляє', () => {
    expect(findCached([entry()], request({ quality: '1080' }, { canConvert: false }))).toBeNull()
    expect(findCached([entry()], request({}, { canConvert: false }))).not.toBeNull()
  })
  it('HDR не потрапляє туди, де дозволено лише нативний SDR, а SDR не підміняє оригінал HDR', () => {
    const hdr = stream({ id: '701', range: 'HLG' })
    const cached = entry({ streamId: '701', range: 'HLG' })
    expect(findCached([cached], request({ color: 'sdr' }, {}, [S1080, hdr]))).not.toBeNull()
    expect(findCached([cached], request({ color: 'hdr' }, {}, [S1080, hdr]))).not.toBeNull()
    expect(findCached([cached], request({ color: 'native' }, {}, [S1080, hdr]))).toBeNull()
    expect(findCached([entry()], request({ color: 'hdr' }, {}, [stream(), hdr]))).toBeNull()
  })
  it('враховує fps і звук', () => {
    expect(findCached([entry({ streamId: '313', fps: 30 })], request())).toBeNull()
    expect(findCached([entry({ audio: false })], request())).toBeNull()
    expect(findCached([entry({ audio: false })], request({}, { noAudio: true }))).not.toBeNull()
  })
  it('ключ залежить від відео, якості, fps, кольору й меж', () => {
    const keys = [request(), request({ quality: '1440' }), request({ fpsCap: '30' }), request({ color: 'hdr' }), request({}, { range: clip(100, 106) }), request({}, { videoId: 'w' }), request({}, { noAudio: true })].map(rangeKey)
    expect(new Set(keys).size).toBe(7)
    expect(rangeKey(request({}, { range: clip(100.01, 105.04) }))).toBe(keys[0])
  })
})

describe('місце на диску', () => {
  it('рахує обсяг із розміру потоку, звуку й довжини', () => {
    // 1000 байтів на 100 с відео, звук 100 байтів, беремо 10 с.
    expect(estimateBytes({ stream: stream(), audioBytes: 100, durationSec: 100, seconds: 10 })).toBe(110)
  })
  it('без розміру від YouTube бере типовий бітрейт якості', () => {
    const at = (height: number, fps = 30): number => estimateBytes({ stream: stream({ height, width: (height * 16) / 9, fps, bytes: null }), audioBytes: null, durationSec: 100, seconds: 10 })
    expect(at(2160)).toBeGreaterThan(at(1080) * 2)
    expect(at(2160, 60)).toBeGreaterThan(at(2160))
  })
  it('вимагає запас ×2,3 на шматки, проміжні файли й результат', () => {
    expect(checkSpace(1_000, 2_300)).toEqual({ enough: true, neededBytes: 2300, freeBytes: 2300 })
    expect(checkSpace(1_000, 2_299).enough).toBe(false)
    expect(checkSpace(1_000, null).enough).toBe(true)
  })
})

/** Шум, схожий на мотор: випадкові імпульси з затуханням, однакові для однакового seed. */
function signal(seconds: number, seed = 1): Float32Array {
  let state = seed
  const random = (): number => ((state = (state * 48271) % 2147483647) / 2147483647) * 2 - 1
  const out = new Float32Array(Math.round(seconds * PCM_RATE))
  let low = 0
  for (let i = 0; i < out.length; i++) out[i] = low = low * 0.92 + random() * 0.3
  return out
}
const part = (source: Float32Array, fromSec: number, seconds: number, change = (x: number, _i: number): number => x): Float32Array =>
  source.slice(Math.round(fromSec * PCM_RATE), Math.round((fromSec + seconds) * PCM_RATE)).map(change)

describe('звукова кореляція', () => {
  const source = signal(40)
  it.each([0, 2.37, 5.9, 11.123])('знаходить зсув %s с точніше за 10 мс', (shift) => {
    const noise = signal(8, 77)
    const found = correlateAudio(part(source, 10, 20), part(source, 10 + shift, 8, (x, i) => x * 0.4 + noise[i]! * 0.1))!
    expect(Math.abs(found.offsetSec - shift)).toBeLessThan(0.01)
    expect(found.confidence).toBeGreaterThan(0.6)
  })
  it('чужий звук не дає впевненості', () => {
    expect(correlateAudio(part(source, 10, 20), signal(8, 99))!.confidence).toBeLessThan(0.3)
  })
  it('повторювана петля не дає впевненості: правильних місць кілька', () => {
    const loop = signal(2, 5)
    const repeat = (seconds: number): Float32Array => Float32Array.from({ length: seconds * PCM_RATE }, (_, i) => loop[i % loop.length]!)
    expect(correlateAudio(repeat(20), repeat(8))!.confidence).toBeLessThan(0.3)
  })
  it('тиша або закороткий уривок: null', () => {
    expect(correlateAudio(new Float32Array(80_000), part(source, 0, 8))).toBeNull()
    expect(correlateAudio(part(source, 0, 20), new Float32Array(32_000))).toBeNull()
    expect(correlateAudio(part(source, 0, 4), part(source, 0, 8))).toBeNull()
  })
})

describe('порівняння кадрів', () => {
  /** Пляма, що рухається: 30 кадрів за секунду. */
  const film = (count: number, moving = true): Uint8Array => {
    const out = new Uint8Array(count * FRAME_BYTES)
    for (let n = 0; n < count; n++)
      for (let y = 0; y < 36; y++)
        for (let x = 0; x < 64; x++) {
          const cx = moving ? 32 + 25 * Math.sin(n / 17) : 32
          const cy = moving ? 18 + 12 * Math.cos(n / 29) : 18
          out[n * FRAME_BYTES + y * 64 + x] = 20 + 200 * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / 60)
        }
    return out
  }
  const take = (frames: Uint8Array, from: number, count: number, change = (v: number) => v): Uint8Array =>
    frames.slice(from * FRAME_BYTES, (from + count) * FRAME_BYTES).map(change)
  it('знаходить місце навіть за інших кольорів', () => {
    const reference = film(400)
    const found = matchFrames(reference, take(reference, 71, 90, (v) => v * 0.6 + 30), 3)!
    expect(found.offsetFrames).toBe(71)
    expect(found.confidence).toBeGreaterThan(0.6)
  })
  it('нерухома картинка не дає впевненості', () => {
    const still = film(400, false)
    expect(matchFrames(still, take(still, 71, 90), 3)!.confidence).toBeLessThan(0.3)
  })
})

describe('справжній початок шматка', () => {
  const sure = (startSec: number) => ({ startSec, confidence: 0.9 })
  const weak = (startSec: number) => ({ startSec, confidence: 0.1 })
  it('службовий початок AAC чи Opus не рахується за паузу перед відео', () => {
    expect(containerStart({ startMs: 0, videoStartMs: 21 })).toBe(-0.021)
    expect(containerStart({ startMs: 0, videoStartMs: 7 })).toBe(-0.007)
    expect(containerStart({ startMs: 0, videoStartMs: 0 })).toBe(0)
    expect(containerStart({ startMs: 0, videoStartMs: 500 })).toBe(0)
    expect(containerStart({ startMs: 55_000, videoStartMs: 55_021 })).toBe(55)
  })
  it('звук підтверджує час контейнера, тоді лишається точніший час контейнера', () => {
    expect(resolveOrigin({ requestedSec: 95, containerSec: 92.01, audio: sure(92.03), frames: null })).toEqual({ originSec: 92.01, method: 'audio' })
  })
  it('контейнер скинув час у нуль: вірить звуку', () => {
    expect(resolveOrigin({ requestedSec: 95, containerSec: 0, audio: sure(92.63), frames: null })).toEqual({ originSec: 92.63, method: 'audio' })
  })
  it('контейнер правдоподібний, але бреше: теж вірить звуку', () => {
    expect(resolveOrigin({ requestedSec: 95, containerSec: 95, audio: sure(92.63), frames: null }).originSec).toBe(92.63)
  })
  it('німе відео: вирішують кадри', () => {
    expect(resolveOrigin({ requestedSec: 95, containerSec: 0, audio: null, frames: sure(92.6) })).toEqual({ originSec: 92.6, method: 'frames' })
    expect(resolveOrigin({ requestedSec: 95, containerSec: 0, audio: weak(99), frames: sure(92.6) }).originSec).toBe(92.6)
  })
  it('без проксі вистачає часу контейнера, якщо він узгоджується із запитом', () => {
    expect(resolveOrigin({ requestedSec: 95, containerSec: 91.2, audio: null, frames: null })).toEqual({ originSec: 91.2, method: 'container' })
    expect(resolveOrigin({ requestedSec: 0, containerSec: 0, audio: null, frames: null })).toEqual({ originSec: 0, method: 'container' })
  })
  it('ніхто не підтвердив: чесно каже, що не впевнений', () => {
    expect(resolveOrigin({ requestedSec: 95, containerSec: 0, audio: weak(3), frames: weak(4) })).toEqual({ originSec: 95, method: 'none' })
    expect(resolveOrigin({ requestedSec: 95, containerSec: 120, audio: null, frames: null }).method).toBe('none')
  })
})

describe('очищення проєкту', () => {
  it('прибирає вихідники лише названих відео, решту кешу й чужі файли не чіпає', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clipvault-drop-'))
    const entry = (key: string, videoId: string) => ({ key, file: `c_${key}.mkv`, videoId, streamId: '', width: 1920, height: 1080, fps: 60, range: 'SDR', audio: true, originSec: 0, startSec: 0, endSec: 10, sync: 'container', bytes: 1, usedAt: Date.now() })
    const entries = [entry('0123456789abcdef', 'aaaaaaaaaaa'), entry('fedcba9876543210', 'bbbbbbbbbbb')]
    await mkdir(dir, { recursive: true })
    for (const { file } of entries) await writeFile(join(dir, file), 'x')
    await writeFile(join(dir, 'edit.prproj'), 'x')
    await writeFile(join(dir, 'conform_cache.json'), JSON.stringify({ version: 1, entries }))
    const conform = new Conform({ dir: () => dir, settings: () => { throw new Error('не потрібні') }, log: () => {}, refresh: async () => null, proxy: async () => null })
    await conform.drop(['aaaaaaaaaaa'])
    expect((await readdir(dir)).sort()).toEqual(['c_fedcba9876543210.mkv', 'conform_cache.json', 'edit.prproj'])
    expect(await conform.storage()).toEqual({ files: 1, bytes: 1 })
    await rm(join(dir, 'edit.prproj'))
    await conform.drop(['bbbbbbbbbbb'])
    await expect(readdir(dir)).rejects.toThrow('ENOENT')
  })
})
