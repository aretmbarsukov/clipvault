import { execFileSync } from 'node:child_process'
import { renameSync } from 'node:fs'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { compatibilityIssues } from '@shared/media'
import { DEFAULT_OPTIONS, type AppEvent, type DownloadOptions, type Settings } from '@shared/types'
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
  }
  async function setup(name: string, scenario: Scenario, { carFolder = async () => null, options = {}, timecodes = '0:11.5-0:16.5 entry drift', capabilities = new Capabilities(), ytDlpPath = fixture.command[scenario] }: Setup = {}) {
    const events: AppEvent[] = []
    const logs: string[] = []
    const settings = (): Settings => ({ language: 'uk', rootDir: join(dir, 'root'), ytDlpPath, ffmpegPath: '', encoder: 'auto', markMode: 'player', previewQuality: '720', cleanProxy: true, defaults: DEFAULT_OPTIONS })
    const projects = new Projects([], {
      file: new JsonFile<unknown>(join(dir, `${name}.json`), () => {}, 5),
      emit: (event) => events.push(event),
      settings,
      trash: (path) => rm(path)
    })
    let finished = (_: [number, number]): void => {}
    const done = new Promise<[number, number]>((resolve) => (finished = resolve))
    const queue = new DownloadQueue({
      projects,
      capabilities,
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
    projects.setMeta(id, sourceId, 'dQw4w9WgXcQ', { title: '', channel: '', durationSec: 40, thumbnail: null, maxHeight: null, vertical: false, qualities: [], chapters: [], heatmap: [] })
    const clips = () => projects.get(id).sources[0]!.clips
    const enqueue = () => queue.enqueue(id, clips().map((c) => ({ sourceId, clipId: c.id })))
    const stages = () => [
      ...new Set(events.flatMap((e) => (e.type === 'project' ? e.project.sources[0]!.clips.slice(0, 1).map((c) => c.status) : [])))
    ]
    const deps = { projects, capabilities, settings, emit: (event: AppEvent) => void events.push(event), log: ({ text }: { text: string }) => void logs.push(text) }
    const tasks = new Tasks(deps)
    const previews = new Previews({ ...deps, dir: join(dir, 'previews') })
    return { tasks, previews, projects, queue, id, sourceId, folder, events, logs, done, clips, enqueue, stages }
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
    expect(parseMeta(stdout)).toMatchObject({ durationSec: 40, maxHeight: 248, vertical: false, channel: 'Test channel' })
    expect(parseMeta(stdout)!.chapters[1]).toEqual({ startSec: 15, endSec: 40, title: 'Дрифт' })
    expect(parseMeta(stdout)!.heatmap).toHaveLength(20)
  })

  it.each<[string, Scenario, 'crop' | 'blur']>([
    ['обрізка', 'h264', 'crop'],
    ['розмитий фон', 'sdr', 'blur'],
    ['розмитий фон з HDR', 'hdrOnly', 'blur']
  ])('вертикальний кадр 9:16: %s', async (name, scenario, frame) => {
    // «Без точної порізки» й збереження HDR не мають скасувати зміну кадру.
    const t = await setup(`vertical ${name}`, scenario, { options: { frame, precise: false, preferSdr: false }, timecodes: '0:12-0:13' })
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
    expect(files.find((f) => f.endsWith('.mp3'))).toBe('dQw4w9WgXcQ.mp3')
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
    ['HDR за вибором, але без збереження оригіналу', 'sdr', { preferSdr: false, keepHdr: false }],
    ['H.264 + AAC', 'h264', {}],
    ['без H.264-опції', 'sdr', { h264: false }]
  ])('точна порізка до кадру, H.264 8-bit: %s', async (name, scenario, options) => {
    const t = await setup(`exact ${name}`, scenario, { options })
    t.enqueue()
    expect(await t.done, t.logs.join('\n')).toEqual([1, 0])
    expect(await readdir(t.folder)).toEqual(['00.11,5-00.16,5 entry drift.mp4'])
    const clip = t.clips()[0]!
    expect(clip.media).toMatchObject({ codec: 'h264', bitDepth: 8, hdr: null, audioCodec: 'aac', fps: 30 })
    expect(clip.colorWarning).toBe(false)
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
    expect(t.stages()).not.toContain('converting')
    expect(compatibilityIssues(t.clips()[0]!.media!)).toEqual([])
    expect(t.logs.some((l) => l.startsWith('▸ ffmpeg'))).toBe(false)
  })

  it('без точної порізки й без H.264 лишає оригінальний потік', async () => {
    const t = await setup('original', 'sdr', { options: { precise: false, h264: false, noAudio: true } })
    t.enqueue()
    expect(await t.done, t.logs.join('\n')).toEqual([1, 0])
    expect(t.clips()[0]!.media).toMatchObject({ codec: 'vp9', bitDepth: 8, audioCodec: null })
  })

  it('качає один кліп в іншій якості, не змінюючи налаштувань проєкту', async () => {
    const t = await setup('quality', 'sdr', { options: { quality: '1080' } })
    t.queue.enqueue(t.id, [{ sourceId: t.sourceId, clipId: t.clips()[0]!.id, quality: '1440' }])
    expect(await t.done, t.logs.join('\n')).toEqual([1, 0])
    expect(t.logs.find((l) => l.startsWith('▸ yt-dlp'))).toContain('height<=1440')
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
    const t = await setup(`keep ${scenario}`, scenario, { options: { preferSdr: false } })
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
    expect(t.clips()[0]).toMatchObject({ colorWarning: true, media: { codec: 'h264', bitDepth: 8, hdr: null } })
  })

  it('коли GPU відмовляє на реальному кліпі, переходить на libx264', async () => {
    const capabilities = new Capabilities()
    capabilities.encoder = async () => 'nvenc'
    const t = await setup('gpu', 'sdr', { capabilities })
    t.enqueue()
    expect(await t.done, t.logs.join('\n')).toEqual([1, 0])
    expect(t.logs.some((l) => l.includes('NVIDIA NVENC не впорався'))).toBe(true)
    expect(t.clips()[0]!.media).toMatchObject({ codec: 'h264', bitDepth: 8 })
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
    t.projects.updateSource(t.id, t.sourceId, { timecodes: '0:10-0:12' })
    t.enqueue()
    expect(await t.done).toEqual([1, 0])
  })

  it('без yt-dlp зупиняє чергу зі зрозумілою помилкою', async () => {
    const t = await setup('missing', 'sdr', { timecodes: '0:01-0:02\n0:03-0:04', ytDlpPath: '/nope/yt-dlp' })
    t.enqueue()
    expect(await t.done).toEqual([0, 1])
    expect(t.clips()[0]).toMatchObject({ status: 'error', error: expect.stringContaining('Не знайдено yt-dlp') })
    expect(t.clips()[1]!.status).toBe('idle')
  })
})
