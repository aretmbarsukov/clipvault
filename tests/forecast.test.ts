import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_EXPORT } from '@shared/edl'
import type { Analysis } from '@shared/ai'
import type { VideoStream } from '@shared/quality'
import { DEFAULT_OPTIONS, type DownloadOptions, type Settings, type VideoMeta } from '@shared/types'
import { Conform } from '../src/main/conform/conform'
import { Forecaster } from '../src/main/forecast'
import { JsonFile } from '../src/main/json-file'
import { Projects } from '../src/main/projects'

const ID = 'dQw4w9WgXcQ'
const GB = 1024 ** 3
const stream = (id: string, height: number, fps: number, range: VideoStream['range'], bytes: number | null): VideoStream => ({ id, width: Math.round((height * 16) / 9), height, fps, codec: 'vp9', range, bytes })
const STREAMS = [
  stream('2160', 2160, 60, 'HLG', 1000_000_000),
  stream('1440', 1440, 60, 'HLG', 500_000_000),
  stream('1080', 1080, 60, 'SDR', 200_000_000),
  stream('720', 720, 60, 'SDR', 100_000_000)
]
const META: VideoMeta = { title: 'Drift', channel: '', durationSec: 1000, thumbnail: null, streams: STREAMS, audioBytes: null, vertical: false, chapters: [], heatmap: [] }

describe('прогноз перед скачуванням', () => {
  let dir: string
  let projects: Projects
  let conform: Conform
  let free: number | null
  let toneMapping: boolean
  let fetched: number
  let proxy: string | null
  let answer: () => Promise<VideoMeta>
  let forecaster: Forecaster

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'clipvault-forecast-'))
    free = 100 * GB
    toneMapping = true
    fetched = 0
    proxy = null
    answer = async () => META
    const file = new JsonFile<unknown>(join(dir, 'projects.json'), () => {}, 5)
    const settings = (): Settings => ({ language: 'uk', rootDir: join(dir, 'root'), ytDlpPath: '', ffmpegPath: '', encoder: 'auto', markMode: 'player', previewQuality: '720', cleanProxy: true, proxyQuality: '720', defaults: DEFAULT_OPTIONS, exportDefaults: DEFAULT_EXPORT })
    projects = new Projects([], { file, emit: () => {}, settings, trash: async () => {} })
    conform = new Conform({ dir: () => join(dir, 'cache'), settings, log: () => {}, refresh: async () => null, proxy: async () => proxy })
    forecaster = new Forecaster({
      projects,
      conform,
      freeBytes: async () => free,
      toneMapping: async () => toneMapping,
      exec: async () => ({
        code: 0,
        lines: [],
        stdout: JSON.stringify({ format: { format_name: 'mov,mp4', start_time: '0', duration: '1000' }, streams: [{ codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', width: 1280, height: 720, avg_frame_rate: '30/1', r_frame_rate: '30/1' }, { codec_type: 'audio', codec_name: 'aac' }] }),
        stalled: false
      }),
      fetchMeta: async () => (fetched++, answer()),
      analysis: async () => null as Analysis | null
    })
    return async () => {
      await file.flush()
      await rm(dir, { recursive: true, force: true })
    }
  })

  async function project(timecodes: string, options: Partial<DownloadOptions> = {}, meta: VideoMeta | null = META) {
    const { id } = await projects.create({ name: 'Edit', note: '', folder: null })
    const sourceId = projects.get(id).sources[0]!.id
    projects.updateOptions(id, options)
    projects.updateSource(id, sourceId, { url: `https://youtu.be/${ID}`, timecodes })
    if (meta) projects.setMeta(id, sourceId, ID, meta)
    return { id, sourceId }
  }

  it('показує доступні якості, обраний потік і приблизний обсяг із запасом 5 с', async () => {
    const { id, sourceId } = await project('1:00-1:10')
    const result = await forecaster.download(id, { kind: 'missing' })
    expect(result.sources).toEqual([
      { sourceId, title: 'Drift', clips: 1, cached: 0, proxied: 0, available: ['2160p60 HDR', '1440p60 HDR', '1080p60 SDR', '720p60 SDR'], choice: '2160p60 HDR', warnings: [], bytes: expect.any(Number), error: null }
    ])
    // 20 секунд із 1000, і трохи звуку.
    expect(result.downloadBytes).toBeGreaterThan(20_000_000)
    expect(result.downloadBytes).toBeLessThan(21_000_000)
    expect(result).toMatchObject({ clips: 1, enough: true, freeBytes: free, fits: null })
    expect(result.neededBytes).toBe(Math.round(result.downloadBytes * 2.3))
  })

  it('каже, що обраної якості немає, і не обіцяє 4K', async () => {
    const { id } = await project('1:00-1:10', {}, { ...META, streams: STREAMS.slice(2) })
    const [source] = (await forecaster.download(id, { kind: 'missing' })).sources
    expect(source).toMatchObject({ choice: '1080p60 SDR', warnings: ['У джерелі немає 2160p, тому буде 1080p60'] })
  })

  it('без zscale чесно попереджає і про нижчу якість, і про кольори', async () => {
    toneMapping = false
    const { id } = await project('1:00-1:10')
    expect((await forecaster.download(id, { kind: 'missing' })).sources[0]).toMatchObject({ choice: '1080p60 SDR', warnings: ['2160p60 у цьому відео є лише в HDR, тому буде 1080p60'] })
    const only = await project('1:00-1:10', {}, { ...META, streams: STREAMS.slice(0, 2) })
    expect((await forecaster.download(only.id, { kind: 'missing' })).sources[0]!.warnings).toEqual(['Цей ffmpeg не має zscale: HDR стане 8-бітним без корекції, кольори можуть бути блідими'])
  })

  it('коли місця мало, називає найвищу якість, яка вміститься', async () => {
    const { id } = await project('1:00-1:10\n5:00-5:10')
    const full = await forecaster.download(id, { kind: 'missing' })
    free = Math.round(full.neededBytes * 0.3)
    expect(await forecaster.download(id, { kind: 'missing' })).toMatchObject({ enough: false, fits: '1080' })
    free = 1000
    expect(await forecaster.download(id, { kind: 'missing' })).toMatchObject({ enough: false, fits: null })
    free = null
    expect(await forecaster.download(id, { kind: 'missing' })).toMatchObject({ enough: true })
  })

  it('обсяг рахує лише потрібні кліпи: нові, усі позначені або один з іншою якістю', async () => {
    const { id, sourceId } = await project('1:00-1:10\n5:00-5:10\n9:00-9:10')
    const [first, second] = projects.get(id).sources[0]!.clips
    projects.patchClip(id, { sourceId, clipId: first!.id }, { fileName: 'a.mp4', status: 'done' })
    projects.selectClips(id, [{ sourceId, clipId: second!.id }], false)
    expect((await forecaster.download(id, { kind: 'missing' })).clips).toBe(1)
    expect((await forecaster.download(id, { kind: 'all' })).clips).toBe(2)
    const one = await forecaster.download(id, { kind: 'clip', sourceId, clipId: second!.id }, { wish: { quality: '720' } })
    expect(one).toMatchObject({ clips: 1, sources: [{ choice: '720p60 SDR' }] })
    expect(projects.get(id).options.quality).toBe('2160')
  })

  it('шматки з кешу не рахуються до завантаження', async () => {
    const { id } = await project('1:00-1:10', { quality: '1080' })
    await mkdir(join(dir, 'cache'), { recursive: true })
    const name = 'c_0123456789abcdef.mkv'
    await writeFile(join(dir, 'cache', name), 'x')
    const entry = { key: '0123456789abcdef', file: name, videoId: ID, streamId: '1080', width: 1920, height: 1080, fps: 60, range: 'SDR', audio: true, originSec: 55, startSec: 55, endSec: 75, sync: 'audio', bytes: 1, usedAt: Date.now() }
    await writeFile(join(dir, 'cache', 'conform_cache.json'), JSON.stringify({ version: 1, entries: [entry] }))
    expect(await forecaster.download(id, { kind: 'missing' })).toMatchObject({ downloadBytes: 0, cacheBytes: 1, sources: [{ cached: 1, bytes: 0 }] })
  })

  it('дані без списку потоків запитує в YouTube один раз і зберігає, а помилку показує біля відео', async () => {
    const { id } = await project('1:00-1:10', {}, { ...META, streams: [] })
    expect((await forecaster.download(id, { kind: 'missing' })).sources[0]!.choice).toBe('2160p60 HDR')
    await forecaster.download(id, { kind: 'missing' })
    expect(fetched).toBe(1)
    await forecaster.download(id, { kind: 'missing' }, { fresh: true })
    expect(fetched).toBe(2)
    answer = async () => Promise.reject(new Error('YouTube не відповідає'))
    const broken = await project('1:00-1:10', {}, null)
    expect((await forecaster.download(broken.id, { kind: 'missing' })).sources[0]).toMatchObject({ error: 'YouTube не відповідає', choice: null, available: [] })
    // Перевірка перед стартом у мережу не йде.
    await forecaster.download(broken.id, { kind: 'missing' }, { offline: true })
    expect(fetched).toBe(3)
  })

  it('пояснює, коли нативного SDR немає', async () => {
    const { id } = await project('1:00-1:10', { color: 'native' }, { ...META, streams: STREAMS.slice(0, 2) })
    expect((await forecaster.download(id, { kind: 'missing' })).sources[0]).toMatchObject({ choice: null, error: expect.stringContaining('немає SDR-версії') })
  })

  it('прогноз рендеру: розмір, звідки кліпи, місце й жовті попередження', async () => {
    const { id, sourceId } = await project('1:00-1:10\n5:00-5:10', { quality: '1080' })
    for (const clip of projects.get(id).sources[0]!.clips) projects.patchClip(id, { sourceId, clipId: clip.id }, { fileName: `${clip.id}.mp4`, status: 'done' })
    projects.updateMontage(id, { export: { size: '2160', aspect: '16:9' } })
    const result = await forecaster.render(id)
    expect(result).toMatchObject({ plan: { width: 3840, height: 2160, fps: 60 }, durationSec: 20, missing: 2, enough: true })
    expect(result.warnings).toEqual(['Експорт більший за вихідники (1080p): це розтягування без нових деталей'])
    expect(result.slots.map((s) => s.label)).toEqual(['1080p60', '1080p60'])
    free = result.neededBytes - 1
    expect((await forecaster.render(id)).enough).toBe(false)
  })

  it('не радить скачати якість, якої в цьому відео немає', async () => {
    const vertical = async (streams: VideoStream[]) => {
      const { id, sourceId } = await project('1:00-1:10', { quality: '1080' }, { ...META, streams })
      projects.patchClip(id, { sourceId, clipId: projects.get(id).sources[0]!.clips[0]!.id }, { fileName: 'a.mp4', status: 'done' })
      return (await forecaster.render(id)).warnings
    }
    expect(await vertical(STREAMS)).toEqual(['Після обрізки 9:16 від 1080p лишається 608×1080 пікселів. Для різкого кадру скачайте 2160p'])
    expect(await vertical(STREAMS.slice(1))).toEqual(['Після обрізки 9:16 від 1080p лишається 608×1080 пікселів. Краще буде з 1440p, більшого в цьому відео немає'])
    expect(await vertical(STREAMS.slice(2))).toEqual(['Після обрізки 9:16 від 1080p лишається 608×1080 пікселів. Кращої якості в цьому відео немає'])
  })

  it('720p з легкої копії не качається, тож і застережень про потоки YouTube немає', async () => {
    const slow = [stream('1080', 1080, 60, 'SDR', 1), stream('720', 720, 30, 'SDR', 1)]
    const { id } = await project('1:00-1:10', { quality: '720' }, { ...META, streams: slow })
    expect((await forecaster.download(id, { kind: 'missing' })).sources[0]).toMatchObject({ proxied: 0, warnings: ['60 fps у цьому відео є лише в 1080p'] })
    proxy = join(dir, 'proxy.mp4')
    await writeFile(proxy, 'x')
    expect(await forecaster.download(id, { kind: 'missing' })).toMatchObject({ downloadBytes: 0, sources: [{ proxied: 1, warnings: [] }] })
  })

  it('порожній ролик не має плану', async () => {
    const { id } = await project('')
    expect(await forecaster.render(id)).toMatchObject({ durationSec: 0, slots: [], missing: 0, warnings: [] })
  })
})
