import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { compatibilityIssues } from '@shared/media'
import { DEFAULT_OPTIONS, type AppEvent, type DownloadOptions, type Settings } from '@shared/types'
import { JsonFile } from '../src/main/json-file'
import { Projects } from '../src/main/projects'
import { DownloadQueue } from '../src/main/queue'
import { Capabilities } from '../src/main/services/capabilities'
import { run } from '../src/main/services/process'
import { buildMetaArgs, parseMeta } from '../src/main/services/ytdlp'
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
    await rm(dir, { recursive: true, force: true })
  })

  interface Setup {
    options?: Partial<DownloadOptions>
    timecodes?: string
    capabilities?: Capabilities
    ytDlpPath?: string
  }
  async function setup(name: string, scenario: Scenario, { options = {}, timecodes = '0:11.5-0:16.5 entry drift', capabilities = new Capabilities(), ytDlpPath = fixture.command[scenario] }: Setup = {}) {
    const events: AppEvent[] = []
    const logs: string[] = []
    const settings = (): Settings => ({ rootDir: join(dir, 'root'), ytDlpPath, ffmpegPath: '', encoder: 'auto', defaults: DEFAULT_OPTIONS })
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
      onProjectFinished: (_, ok, failed) => finished([ok, failed])
    })
    const { id, folder } = await projects.create({ name, note: '', folder: null })
    const sourceId = projects.get(id).sources[0]!.id
    projects.updateOptions(id, { pauseSec: 0, ...options })
    projects.updateSource(id, sourceId, { url: 'https://youtu.be/dQw4w9WgXcQ', timecodes })
    projects.setMeta(id, sourceId, 'dQw4w9WgXcQ', { title: '', channel: '', durationSec: 40, thumbnail: null, maxHeight: null, vertical: false })
    const clips = () => projects.get(id).sources[0]!.clips
    const enqueue = () => queue.enqueue(id, clips().map((c) => ({ sourceId, clipId: c.id })))
    const stages = () => [
      ...new Set(events.flatMap((e) => (e.type === 'project' ? e.project.sources[0]!.clips.slice(0, 1).map((c) => c.status) : [])))
    ]
    return { projects, queue, id, sourceId, folder, events, logs, done, clips, enqueue, stages }
  }

  it('отримує дані про відео', async () => {
    const { stdout } = await run(fixture.command.sdr, buildMetaArgs('https://youtu.be/x', 'none', ''), { captureStdout: true }).result
    expect(parseMeta(stdout)).toMatchObject({ durationSec: 40, maxHeight: 248, vertical: false, channel: 'Test channel' })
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

  const processes = (): string => {
    try {
      return execFileSync('pgrep', ['-af', `(ffmpeg|yt-dlp).*${dir}|tmp_result`]).toString()
    } catch {
      return ''
    }
  }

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
