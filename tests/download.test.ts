import { execFileSync } from 'node:child_process'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_EXPORT } from '@shared/edl'
import { compatibilityIssues } from '@shared/media'
import { Conform } from '../src/main/conform/conform'
import { DEFAULT_OPTIONS, type AppEvent, type DownloadOptions, type Settings, type VideoMeta } from '@shared/types'
import { JsonFile } from '../src/main/json-file'
import { Previews } from '../src/main/previews'
import { Projects } from '../src/main/projects'
import { DownloadQueue } from '../src/main/queue'
import { Capabilities } from '../src/main/services/capabilities'
import { buildProbeArgs, parseProbe } from '../src/main/services/ffmpeg'
import { run } from '../src/main/services/process'
import { buildMetaArgs, parseMeta } from '../src/main/services/ytdlp'
import { Tasks } from '../src/main/tasks'
import { createFixture, inspectClip, type Fixture, type Scenario } from './fixture/setup'

// Запуск: CLIPVAULT_TEST_YTDLP=/шлях/до/yt-dlp npm test (Linux або macOS, потрібні ffmpeg і ffprobe у PATH)
const ytDlp = process.env.CLIPVAULT_TEST_YTDLP

describe.skipIf(!ytDlp)('черга зі справжніми yt-dlp та ffmpeg', () => {
  let dir: string
  let fixture: Fixture

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'clipvault-dl-'))
    fixture = await createFixture(dir, ytDlp!)
  }, 90_000)
  afterAll(async () => {
    fixture.server.close()
    // Відкладений запис проєктів може потрапити якраз на видалення, тому повторюємо.
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  interface Setup {
    options?: Partial<DownloadOptions>
    timecodes?: string
    capabilities?: Capabilities
    ytDlpPath?: string
    carFolder?: () => Promise<string | null>
    proxy?: string
    meta?: VideoMeta
  }
  async function setup(name: string, scenario: Scenario, { carFolder = async () => null, options = {}, timecodes = '0:11.5-0:16.5 entry drift', capabilities = new Capabilities(), ytDlpPath = fixture.command[scenario], proxy, meta = fixture.meta[scenario] }: Setup = {}) {
    const events: AppEvent[] = []
    const logs: string[] = []
    const settings = (): Settings => ({ language: 'uk', rootDir: join(dir, 'root'), ytDlpPath, ffmpegPath: '', encoder: 'auto', markMode: 'player', previewQuality: '720', cleanProxy: true, proxyQuality: '720', defaults: DEFAULT_OPTIONS, exportDefaults: DEFAULT_EXPORT })
    const projects = new Projects([], {
      file: new JsonFile<unknown>(join(dir, `${name}.json`), () => {}, 5),
      emit: (event) => events.push(event),
      settings,
      trash: (path) => rm(path)
    })
    let finished = (_: [number, number]): void => {}
    const done = new Promise<[number, number]>((resolve) => (finished = resolve))
    const cache = join(dir, `cache ${name}`)
    const conform = new Conform({ dir: () => cache, settings, log: ({ text }) => logs.push(text), refresh: async () => fixture.meta[scenario], proxy: async () => proxy ?? null, backoffMs: [10, 20] })
    const queue = new DownloadQueue({
      projects,
      capabilities,
      conform,
      settings,
      emit: (event) => events.push(event),
      log: ({ text }) => logs.push(text),
      onProjectFinished: (_, ok, failed) => finished([ok, failed]),
      carFolder
    })
    const { id, folder } = await projects.create({ name, note: '', folder: null })
    const sourceId = projects.get(id).sources[0]!.id
    projects.updateOptions(id, { pauseSec: 0, ...options })
    projects.updateSource(id, sourceId, { url: 'https://youtu.be/dQw4w9WgXcQ', timecodes })
    projects.setMeta(id, sourceId, 'dQw4w9WgXcQ', meta)
    const clips = () => projects.get(id).sources[0]!.clips
    const enqueue = () => queue.enqueue(id, clips().map((c) => ({ sourceId, clipId: c.id })))
    const stages = () => [
      ...new Set(events.flatMap((e) => (e.type === 'project' ? e.project.sources[0]!.clips.slice(0, 1).map((c) => c.status) : [])))
    ]
    const deps = { projects, capabilities, conform, settings, emit: (event: AppEvent) => void events.push(event), log: ({ text }: { text: string }) => void logs.push(text) }
    const tasks = new Tasks(deps)
    const previews = new Previews({ ...deps, dir: join(dir, 'previews') })
    /** Скільки разів зверталися до YouTube. */
    const downloads = (): string[] => logs.filter((l) => l.startsWith('▸ yt-dlp'))
    return { cache, conform, downloads, tasks, previews, projects, queue, id, sourceId, folder, events, logs, done, clips, enqueue, stages }
  }

  const processes = (): string => {
    try {
      return execFileSync('pgrep', ['-af', `(ffmpeg|yt-dlp).*${dir}`]).toString()
    } catch {
      return ''
    }
  }

  it('отримує дані про відео', async () => {
    const { stdout } = await run(fixture.command.sdr, buildMetaArgs('https://youtu.be/x', 'none', ''), { captureStdout: true }).result
    expect(parseMeta(stdout)).toMatchObject({ durationSec: 40, streams: [{ id: '313', range: 'SDR', height: 248 }, { id: '337', range: 'HLG' }], vertical: false, channel: 'Test channel' })
    expect(parseMeta(stdout)!.chapters[1]).toEqual({ startSec: 15, endSec: 40, title: 'Дрифт' })
    expect(parseMeta(stdout)!.heatmap).toHaveLength(20)
  })

  it.each<[string, Scenario, 'crop' | 'blur']>([
    ['обрізка', 'h264', 'crop'],
    ['розмитий фон', 'sdr', 'blur'],
    ['розмитий фон з HDR', 'hdrOnly', 'blur']
  ])('вертикальний кадр 9:16: %s', async (name, scenario, frame) => {
    // «Без точної порізки» й збереження HDR не мають скасувати зміну кадру.
    const t = await setup(`vertical ${name}`, scenario, { options: { frame, precise: false, color: 'hdr' }, timecodes: '0:12-0:13' })
    t.enqueue()
    expect(await t.done, t.logs.join('\n')).toEqual([1, 0])
    expect(t.clips()[0]!.media).toMatchObject({ width: 1080, height: 1920, codec: 'h264', bitDepth: 8, hdr: null })
  })

  it('кладе кліп у підпапку машини лише з увімкненою опцією, а видалення прибирає і порожню підпапку', async () => {
    const carFolder = async (): Promise<string> => 'BMW: M3/G80'
    const on = await setup('cars on', 'h264', { options: { carFolders: true }, timecodes: '0:12-0:13 m3_g80_01_drift', carFolder })
    on.enqueue()
    expect(await on.done, on.logs.join('\n')).toEqual([1, 0])
    expect(on.clips()[0]!.fileName).toBe('BMW M3 G80/00.12-00.13 m3_g80_01_drift.mp4')
    expect(await readdir(join(on.folder, 'BMW M3 G80'))).toHaveLength(1)
    await on.projects.deleteClip(on.id, { sourceId: on.sourceId, clipId: on.clips()[0]!.id })
    expect(await readdir(on.folder)).toEqual([])

    const off = await setup('cars off', 'h264', { timecodes: '0:12-0:13', carFolder })
    off.enqueue()
    await off.done
    expect(off.clips()[0]!.fileName).toBe('00.12-00.13.mp4')
  })

  it('склеює однакові кліпи без перекодування, а різні приводить до одного формату', async () => {
    const capabilities = new Capabilities()
    const t = await setup('merge', 'sdr', { timecodes: '0:01-0:03\n0:10-0:13', capabilities })
    const merged = async (): Promise<string[]> => (await readdir(t.folder)).filter((n) => n.includes('разом')).sort()
    t.enqueue()
    expect(await t.done, t.logs.join('\n')).toEqual([2, 0])
    let encoderAsked = 0
    capabilities.encoder = async () => (encoderAsked++, 'cpu')
    await t.tasks.mergeClips(t.id)
    expect(await merged()).toEqual(['merge - разом.mp4'])
    expect(encoderAsked).toBe(0)
    expect(await inspectClip(join(t.folder, 'merge - разом.mp4'))).toMatchObject({ count: 150, first: 30, last: 389 })

    // Другий кліп без звуку й в іншому розмірі.
    const second = join(t.folder, t.clips()[1]!.fileName!)
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', second, '-an', '-vf', 'scale=320:400,fps=25', `${second}.tmp.mp4`])
    renameSync(`${second}.tmp.mp4`, second)
    await t.tasks.mergeClips(t.id)
    expect(await merged()).toHaveLength(2)
    const probe = parseProbe((await run('ffprobe', buildProbeArgs(join(t.folder, (await merged())[0]!)), { captureStdout: true }).result).stdout)!
    expect(probe.media).toMatchObject({ width: 440, height: 248, fps: 30, audioCodec: null })
    expect(Math.abs(probe.durationMs! - 5000)).toBeLessThan(80)
    expect(encoderAsked).toBe(1)
    expect(await readdir(t.folder)).toHaveLength(4)
  })

  it('коли GPU відмовляє під час склейки, усі частини кодує CPU', async () => {
    const capabilities = new Capabilities()
    const t = await setup('merge gpu', 'sdr', { timecodes: '0:01-0:02\n0:10-0:11', capabilities })
    t.enqueue()
    expect(await t.done).toEqual([2, 0])
    const second = join(t.folder, t.clips()[1]!.fileName!)
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', second, '-vf', 'scale=320:200', `${second}.tmp.mp4`])
    renameSync(`${second}.tmp.mp4`, second)
    capabilities.encoder = async () => 'nvenc'
    await t.tasks.mergeClips(t.id)
    expect(await readdir(t.folder)).toContain('merge gpu - разом.mp4')
  })

  it('зберігає кадр і звук, а зайву другу дію відхиляє', async () => {
    const t = await setup('extras', 'sdr', { timecodes: '0:10-0:12' })
    t.enqueue()
    expect(await t.done).toEqual([1, 0])
    const ref = { sourceId: t.sourceId, clipId: t.clips()[0]!.id }
    expect(await t.tasks.saveFrame(t.id, ref, 1000)).toBe('00.10-00.12 кадр 1,0с.png')
    const audio = t.tasks.downloadAudio(t.id, t.sourceId)
    await expect(t.tasks.downloadAudio(t.id, t.sourceId)).rejects.toThrow('Завантаження звуку')
    await audio
    const files = await readdir(t.folder)
    expect(files).toHaveLength(3)
    expect(files.find((f) => f.endsWith('.mp3'))).toBe('Tokyo night drift, повний заїзд.mp3')
    expect(t.projects.get(t.id).stats.files).toBe(3)
  })

  it('готує копію для розмітки один раз, а скасування нічого не лишає', async () => {
    const t = await setup('preview', 'sdr')
    const previewDir = join(dir, 'previews')
    fixture.setSlow(true)
    const cancelled = t.previews.prepare('dQw4w9WgXcQ', 'none')
    const outcome = cancelled.catch((e: Error) => e.message)
    await new Promise((r) => setTimeout(r, 1500))
    await t.previews.cancel()
    fixture.setSlow(false)
    expect(await outcome).toBe('Скасовано')
    expect(await readdir(previewDir)).toEqual([])
    expect(processes()).toBe('')
    await Promise.all([t.previews.prepare('dQw4w9WgXcQ', 'none'), t.previews.prepare('dQw4w9WgXcQ', 'none')])
    expect(await readdir(previewDir)).toEqual(['dQw4w9WgXcQ.mp4'])
    expect((await inspectClip(join(previewDir, 'dQw4w9WgXcQ.mp4'))).count).toBe(1200)
    expect(() => t.previews.path('../../etc/x')).toThrow()
  })

  // Кадри 345–494 це рівно 11.5–16.5 с за 30 fps, а біп 12-ї секунди має бути на 0.5 с.
  const EXACT = { count: 150, first: 345, last: 494 }

  it.each<[string, Scenario, Partial<DownloadOptions>]>([
    ['SDR VP9', 'sdr', {}],
    ['лише HDR', 'hdrOnly', {}],
    ['H.264 + AAC', 'h264', {}],
    ['без H.264-опції', 'sdr', { h264: false }]
  ])('точна порізка до кадру, H.264 8-bit: %s', async (name, scenario, options) => {
    const t = await setup(`exact ${name}`, scenario, { options })
    t.enqueue()
    expect(await t.done, t.logs.join('\n')).toEqual([1, 0])
    expect(await readdir(t.folder)).toEqual(['00.11,5-00.16,5 entry drift.mp4'])
    const clip = t.clips()[0]!
    expect(clip.media).toMatchObject({ codec: 'h264', bitDepth: 8, hdr: null, audioCodec: 'aac', fps: 30 })
    expect(clip.origin).toMatchObject({ tier: 248, wanted: '2160', from: 'youtube', tone: scenario === 'hdrOnly' ? 'zscale' : 'none', synced: true, encoder: 'cpu', failedEncoder: null })
    const { beep, ...frames } = await inspectClip(join(t.folder, clip.fileName!))
    expect(frames).toEqual(EXACT)
    expect(Math.abs(beep! - 0.5)).toBeLessThan(0.02)
    expect(t.stages()).toEqual(['idle', 'queued', 'downloading', 'converting', 'checking', 'done'])
    expect(t.events.some((e) => e.type === 'progress' && e.percent > 50)).toBe(true)
  })

  it('не перекодовує потік, який уже сумісний', async () => {
    const t = await setup('rename', 'h264', { options: { precise: false } })
    t.enqueue()
    expect(await t.done, t.logs.join('\n')).toEqual([1, 0])
    expect(compatibilityIssues(t.clips()[0]!.media!)).toEqual([])
    expect(t.clips()[0]!.origin!.encoder).toBeNull()
    expect(t.logs.some((l) => l.startsWith('▸ ffmpeg') && l.includes('libx264'))).toBe(false)
  })

  it('без точної порізки й без H.264 лишає оригінальний потік', async () => {
    const t = await setup('original', 'sdr', { options: { precise: false, h264: false, noAudio: true } })
    t.enqueue()
    expect(await t.done, t.logs.join('\n')).toEqual([1, 0])
    expect(t.clips()[0]!.media).toMatchObject({ codec: 'vp9', bitDepth: 8, audioCodec: null })
  })

  it('качає один кліп в іншій якості, не змінюючи налаштувань проєкту', async () => {
    const t = await setup('quality', 'sdr', { options: { quality: '1080' } })
    t.queue.enqueue(t.id, [{ sourceId: t.sourceId, clipId: t.clips()[0]!.id, wish: { quality: '1440' } }])
    expect(await t.done, t.logs.join('\n')).toEqual([1, 0])
    expect(t.downloads()[0]).toContain('height<=1440')
    expect(t.clips()[0]!.origin!.wanted).toBe('1440')
    expect(t.projects.get(t.id).options.quality).toBe('1080')
    expect(t.clips()[0]!.status).toBe('done')
  })

  it('«Без звуку» дає лише відео', async () => {
    const t = await setup('mute', 'sdr', { options: { noAudio: true } })
    t.enqueue()
    expect(await t.done, t.logs.join('\n')).toEqual([1, 0])
    expect(t.clips()[0]!.media).toMatchObject({ codec: 'h264', audioCodec: null })
    expect(await inspectClip(join(t.folder, t.clips()[0]!.fileName!))).toEqual({ ...EXACT, beep: null })
  })

  it.each([['sdr', 'vp9'], ['hdrOnly', 'av1']] as const)('оригінал HDR не чіпає (%s)', async (scenario, codec) => {
    const t = await setup(`keep ${scenario}`, scenario, { options: { color: 'hdr' } })
    t.enqueue()
    expect(await t.done, t.logs.join('\n')).toEqual([1, 0])
    expect(t.clips()[0]!.media).toMatchObject({ codec, bitDepth: 10, hdr: 'HLG' })
    expect((await inspectClip(join(t.folder, t.clips()[0]!.fileName!))).last).toBe(494)
  })

  it('без zscale попереджає про колір, але файл лишається сумісним', async () => {
    const capabilities = new Capabilities()
    capabilities.toneMapping = async () => false
    const t = await setup('plain', 'hdrOnly', { capabilities })
    t.enqueue()
    expect(await t.done, t.logs.join('\n')).toEqual([1, 0])
    expect(t.clips()[0]).toMatchObject({ origin: { tone: 'plain', hdr: true }, media: { codec: 'h264', bitDepth: 8, hdr: null } })
  })

  it('коли GPU відмовляє на реальному кліпі, переходить на libx264', async () => {
    const capabilities = new Capabilities()
    capabilities.encoder = async () => 'nvenc'
    const t = await setup('gpu', 'sdr', { capabilities })
    t.enqueue()
    expect(await t.done, t.logs.join('\n')).toEqual([1, 0])
    expect(t.logs.some((l) => l.includes('NVIDIA NVENC не впорався'))).toBe(true)
    expect(t.clips()[0]).toMatchObject({ media: { codec: 'h264', bitDepth: 8 }, origin: { encoder: 'cpu', failedEncoder: 'nvenc' } })
  })

  it.each(['downloading', 'converting'] as const)('«Зупинити» на етапі %s вбиває процеси й прибирає tmp', async (stage) => {
    fixture.setSlow(stage === 'downloading')
    const t = await setup(`stop ${stage}`, 'sdr', { timecodes: '0:01-0:39\n0:10-0:12' })
    t.enqueue()
    while (t.clips()[0]!.status !== stage) await new Promise((r) => setTimeout(r, 5))
    await new Promise((r) => setTimeout(r, stage === 'downloading' ? 1500 : 150))
    expect(t.clips()[0]!.status).toBe(stage)
    await t.queue.stop(t.id)
    fixture.setSlow(false)
    expect(processes()).toBe('')
    expect(t.clips().map((c) => c.status)).toEqual(['idle', 'idle'])
    expect(await readdir(t.folder)).toEqual([])
    expect((await readdir(t.cache).catch(() => [])).filter((n) => n.startsWith('tmp_'))).toEqual([])
    t.projects.updateSource(t.id, t.sourceId, { timecodes: '0:10-0:12' })
    t.enqueue()
    expect(await t.done).toEqual([1, 0])
  })

  const frames = async (t: Awaited<ReturnType<typeof setup>>, index = 0) => inspectClip(join(t.folder, t.clips()[index]!.fileName!))

  it('сусідні кліпи качає одним відрізком, а повторне скачування зі зсувом на 0,3 с бере з диска', async () => {
    const t = await setup('chunks', 'sdr', { timecodes: '0:20-0:21\n0:23-0:24' })
    t.enqueue()
    expect(await t.done, t.logs.join('\n')).toEqual([2, 0])
    expect(t.downloads()).toHaveLength(1)
    expect(t.downloads()[0]).toContain('*15-29')
    expect([await frames(t, 0), await frames(t, 1)]).toMatchObject([{ first: 600, last: 629 }, { first: 690, last: 719 }])
    await t.projects.deleteClip(t.id, { sourceId: t.sourceId, clipId: t.clips()[0]!.id })
    t.projects.updateSource(t.id, t.sourceId, { timecodes: '0:20.3-0:21.3' })
    t.enqueue()
    while (!t.clips().find((c) => c.id === '20300-21300')?.fileName) await new Promise((r) => setTimeout(r, 20))
    expect(t.downloads()).toHaveLength(1)
    expect(await frames(t, 0)).toMatchObject({ count: 30, first: 609, last: 638 })
  })

  it('коли потрібна більша частина відео, качає його цілим і не губить кадри', async () => {
    const t = await setup('full', 'sdr', { timecodes: '0:02-0:20\n0:36-0:39.5' })
    t.enqueue()
    expect(await t.done, t.logs.join('\n')).toEqual([2, 0])
    expect(t.downloads()).toHaveLength(1)
    expect(t.downloads()[0]).not.toContain('--download-sections')
    expect([await frames(t, 0), await frames(t, 1)]).toMatchObject([{ count: 540, first: 60, last: 599 }, { count: 105, first: 1080, last: 1184 }])
  })

  it.each([
    ['цілий файл', '0:02-0:20\n0:30-0:31', [{ count: 1080, first: 120, last: 1199 }, { count: 60, first: 1800, last: 1859 }]],
    ['шматок від нульової секунди', '0:01-0:02', [{ count: 60, first: 60, last: 119 }]]
  ])('службовий початок AAC не зсуває різ на кадр у 60 fps: %s', async (name, timecodes, expected) => {
    const t = await setup(`priming ${name}`, 'fast', { timecodes })
    t.enqueue()
    expect(await t.done, t.logs.join('\n')).toEqual([expected.length, 0])
    expect(await Promise.all(expected.map((_, i) => frames(t, i)))).toMatchObject(expected)
  })

  it('1080p з диска підходить для 720p, а для 1080p після 720p качає заново', async () => {
    const t = await setup('reuse', 'ladder', { options: { quality: '1080' }, timecodes: '0:20-0:21' })
    const again = async (wish: Partial<DownloadOptions>, height: number): Promise<void> => {
      t.queue.enqueue(t.id, [{ sourceId: t.sourceId, clipId: t.clips()[0]!.id, wish }])
      while (t.queue.isBusy(t.id)) await new Promise((r) => setTimeout(r, 20))
      expect(t.clips()[0], t.logs.join('\n')).toMatchObject({ status: 'done', error: null, media: { height } })
      expect(await frames(t)).toMatchObject({ count: 30, first: 600, last: 629 })
    }
    await again({}, 1080)
    expect(t.clips()[0]!.origin).toMatchObject({ tier: 1080, from: 'youtube' })
    await again({ quality: '720' }, 720)
    await again({ quality: '2160' }, 1080)
    expect(t.downloads()).toHaveLength(1)
    await t.conform.clear()
    await again({ quality: '720' }, 720)
    await again({}, 1080)
    expect(t.downloads()).toHaveLength(3)
  })

  it('720p ріже з легкої копії без жодного звернення до YouTube', async () => {
    const t = await setup('proxy', 'ladder', { options: { quality: '720' }, proxy: fixture.proxy.hd })
    t.enqueue()
    expect(await t.done, t.logs.join('\n')).toEqual([1, 0])
    expect(t.downloads()).toEqual([])
    expect(t.clips()[0]).toMatchObject({ media: { height: 720 }, origin: { from: 'proxy', tier: 720 } })
    expect(await frames(t)).toMatchObject(EXACT)
  })

  it.each([
    ['за звуком', 'small', {}, 'звук'],
    ['за кадрами, якщо відео німе', 'silent', { noAudio: true }, 'кадри']
  ] as const)('контейнер загубив час початку: знаходить його %s', async (name, proxy, options, how) => {
    const t = await setup(`reset ${name}`, 'reset', { options, proxy: fixture.proxy[proxy] })
    t.enqueue()
    expect(await t.done, t.logs.join('\n')).toEqual([1, 0])
    expect(t.logs.find((l) => l.includes('Початок шматка'))).toContain(how)
    expect(t.clips()[0]!.origin!.synced).toBe(true)
    expect(t.downloads()).toHaveLength(1)
    const found = await frames(t)
    expect(found.count).toBe(150)
    expect(Math.abs(found.first - EXACT.first), t.logs.join('\n')).toBeLessThanOrEqual(1)
  })

  it('без копії й без часу в контейнері качає ще раз і просить перевірити синхрон', async () => {
    const t = await setup('reset alone', 'reset')
    t.enqueue()
    expect(await t.done, t.logs.join('\n')).toEqual([1, 0])
    expect(t.downloads()).toHaveLength(2)
    expect(t.clips()[0]!.origin!.synced).toBe(false)
    expect(await frames(t)).toMatchObject(EXACT)
  })

  it('після 403 оновлює список форматів і пробує знову, не зупиняючи чергу', async () => {
    const t = await setup('403', 'sdr')
    fixture.failNext(1)
    t.enqueue()
    expect(await t.done, t.logs.join('\n')).toEqual([1, 0])
    expect(t.downloads()).toHaveLength(2)
    fixture.setStatus(403)
    const broken = await setup('403 always', 'sdr', { timecodes: '0:01-0:02\n0:30-0:31' })
    broken.enqueue()
    const result = await broken.done
    fixture.setStatus(null)
    expect(result).toEqual([0, 2])
    expect(broken.downloads()).toHaveLength(6)
    expect(broken.downloads()[2]).not.toContain('313+bestaudio')
    expect(await readdir(broken.cache)).toEqual([])
  })

  it('«Тільки нативний SDR» не качає HDR і пояснює чому', async () => {
    const t = await setup('native', 'hdrOnly', { options: { color: 'native' } })
    t.enqueue()
    expect(await t.done).toEqual([0, 1])
    expect(t.clips()[0]!.error).toContain('немає SDR-версії')
    expect(t.downloads()).toEqual([])
  })

  it('кеш прибирає лише власні файли', async () => {
    const t = await setup('prune', 'sdr')
    t.enqueue()
    await t.done
    writeFileSync(join(t.cache, 'мій.prproj'), 'x')
    writeFileSync(join(t.cache, 'c_0123456789abcdef.mkv'), 'x')
    mkdirSync(join(t.cache, 'tmp_conform_dead'))
    await t.conform.prune()
    expect((await readdir(t.cache)).filter((n) => !/^c_/.test(n)).sort()).toEqual(['conform_cache.json', 'мій.prproj'])
    expect(await t.conform.storage()).toMatchObject({ files: 1 })
    await t.conform.clear()
    expect((await readdir(t.cache)).filter((n) => n !== 'conform_cache.json')).toEqual(['мій.prproj'])
  })

  it('без yt-dlp зупиняє чергу зі зрозумілою помилкою', async () => {
    const t = await setup('missing', 'sdr', { timecodes: '0:01-0:02\n0:03-0:04', ytDlpPath: '/nope/yt-dlp' })
    t.enqueue()
    expect(await t.done).toEqual([0, 1])
    expect(t.clips()[0]).toMatchObject({ status: 'error', error: expect.stringContaining('Не знайдено yt-dlp') })
    expect(t.clips()[1]!.status).toBe('idle')
  })
})
