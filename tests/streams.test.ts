import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_EXPORT } from '@shared/edl'
import { detectSupport } from '@shared/codecs'
import { DEFAULT_OPTIONS, type AppEvent, type Project, type Settings, type StreamRequest } from '@shared/types'
import { JsonFile } from '../src/main/json-file'
import { Projects } from '../src/main/projects'
import { StreamProxy } from '../src/main/stream-proxy'
import { Streams } from '../src/main/streams'
import { Videos } from '../src/main/videos'

const LINK = 'https://youtu.be/dQw4w9WgXcQ'
const support = detectSupport(() => 'probably')

/** Замість yt-dlp: пише кожен запуск у журнал, чекає задану паузу й віддає JSON. */
describe.skipIf(process.platform === 'win32')('потоки для плеєра', () => {
  let dir: string
  let ytDlp: string
  let projects: Projects
  let videos: Videos
  let proxy: StreamProxy
  let streams: Streams
  let events: AppEvent[]
  const controller = (): AbortSignal => new AbortController().signal
  const calls = (): string[] => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n') : [])
  const alive = (): number => readdirSync(dir).filter((name) => name.startsWith('running')).length

  const script = (body: string): void => {
    writeFileSync(ytDlp, `#!/bin/bash\necho "$*" >> ${dir}/calls\n${body}\n`)
    chmodSync(ytDlp, 0o755)
  }
  const info = (expiresInSec: number): string =>
    JSON.stringify({
      title: 'Нічний заїзд: фінал?',
      duration: 2400,
      formats: [
        { format_id: '247', url: `https://x.googlevideo.com/v?expire=${Math.round(Date.now() / 1000) + expiresInSec}`, protocol: 'https', ext: 'webm', vcodec: 'vp9', acodec: 'none', width: 1280, height: 720, fps: 30, dynamic_range: 'SDR' },
        { format_id: '251', url: 'https://x.googlevideo.com/a', protocol: 'https', ext: 'webm', vcodec: 'none', acodec: 'opus', abr: 130 }
      ]
    })
  const answer = (expiresInSec = 20_000, delay = 0): void => {
    writeFileSync(join(dir, 'info.json'), info(expiresInSec))
    script(`${delay ? `sleep ${delay}` : ''}\ncat ${dir}/info.json`)
  }
  const request = (project: Project, patch: Partial<StreamRequest> = {}): StreamRequest => ({
    playerId: 'p1', projectId: project.id, sourceId: project.sources[0]!.id, quality: '720', support, exclude: [], refresh: false, ...patch
  })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'clipvault-streams-'))
    ytDlp = join(dir, 'yt-dlp')
    events = []
    const settings = (): Settings => ({ language: 'uk', rootDir: join(dir, 'root'), ytDlpPath: ytDlp, ffmpegPath: '', encoder: 'auto', markMode: 'player', previewQuality: '720', cleanProxy: true, proxyQuality: '720', defaults: DEFAULT_OPTIONS, exportDefaults: DEFAULT_EXPORT })
    projects = new Projects([], { file: new JsonFile(join(dir, 'projects.json'), () => {}), emit: (e) => events.push(e), settings, trash: async () => {} })
    videos = new Videos({ settings, log: () => {} })
    proxy = new StreamProxy({ log: () => {} })
    streams = new Streams({ projects, videos, proxy, log: () => {} })
  })
  afterEach(async () => {
    await videos.cancelAll()
    await streams.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  it('назва, якості й потоки беруться з одного запуску yt-dlp', async () => {
    answer(20_000, 0.2)
    const project = await projects.quickStart(LINK)
    const [video, stream] = await Promise.all([
      videos.get('dQw4w9WgXcQ', 'none', { signal: controller(), newerThan: 0 }),
      streams.resolve(request(project))
    ])
    expect(calls()).toHaveLength(1)
    expect(calls()[0]).toMatch(/--no-playlist .*--dump-json --no-download -- https:\/\/www\.youtube\.com\/watch\?v=dQw4w9WgXcQ$/)
    expect(video.meta.streams).toMatchObject([{ id: '247', height: 720, fps: 30, codec: 'vp9', range: 'SDR' }])
    expect(stream).toMatchObject({ videoFormat: '247', audioFormat: '251', height: 720, durationSec: 2400, hasSound: true })
    // У вікно потрапляє лише локальна адреса.
    expect(JSON.stringify(stream)).not.toContain('googlevideo')
  })

  it('протухлі адреси просить знову, свіжі бере з пам’яті', async () => {
    answer(60)
    const project = await projects.quickStart(LINK)
    await streams.resolve(request(project))
    await streams.resolve(request(project))
    expect(calls()).toHaveLength(2)
    answer()
    await streams.resolve(request(project))
    await streams.resolve(request(project, { quality: '480' }))
    expect(calls()).toHaveLength(3)
  })

  it('оновлення завжди запускає yt-dlp і закриває старі адреси', async () => {
    answer()
    const project = await projects.quickStart(LINK)
    const old = await streams.resolve(request(project))
    const fresh = await streams.resolve(request(project, { refresh: true }))
    expect(calls()).toHaveLength(2)
    expect(fresh.videoUrl).not.toBe(old.videoUrl)
    expect((await fetch(old.videoUrl)).status).toBe(404)
  })

  it('закриття плеєра вбиває yt-dlp, а результат ігнорується', async () => {
    script(`touch ${dir}/running; trap 'rm ${dir}/running' EXIT; echo $$ > ${dir}/pid; sleep 30`)
    const project = await projects.quickStart(LINK)
    const pending = streams.resolve(request(project)).catch((error: Error) => error.message)
    await vi.waitFor(() => expect(existsSync(join(dir, 'pid'))).toBe(true))
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'))
    streams.release('p1')
    expect(await pending).toBe('Скасовано')
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow())
  })

  it('процес живе, поки на нього чекає хоч хтось', async () => {
    answer(20_000, 0.3)
    const first = new AbortController()
    const a = videos.get('dQw4w9WgXcQ', 'none', { signal: first.signal, newerThan: 0 }).catch((error: Error) => error.message)
    const b = videos.get('dQw4w9WgXcQ', 'none', { signal: controller(), newerThan: 0 })
    first.abort()
    expect(await a).toBe('Скасовано')
    expect((await b).formats).toHaveLength(2)
    expect(calls()).toHaveLength(1)
  })

  it('кожна причина відмови має свій код для кнопки', async () => {
    const project = await projects.quickStart(LINK)
    const code = (patch = {}): Promise<unknown> => streams.resolve(request(project, patch)).then(() => 'ok', (error: { code?: string }) => error.code)
    const fail = (text: string): void => script(`echo "${text}" >&2; exit 1`)
    for (const [text, expected] of [
      ["ERROR: [youtube] x: Sign in to confirm you're not a bot.", 'auth'],
      ['ERROR: [youtube] x: Sign in to confirm your age.', 'auth'],
      ['ERROR: [youtube] x: Private video. Sign in', 'gone'],
      ['ERROR: [youtube] x: Video unavailable', 'gone'],
      ['ERROR: Failed to resolve www.youtube.com', 'network'],
      ['WARNING: [youtube] No supported JavaScript runtime could be found\nERROR: [youtube] x: Requested format is not available', 'deno']
    ] as const) {
      fail(text)
      expect([text, await code()]).toEqual([text, expected])
    }
    answer()
    expect(await code({ support: detectSupport(() => '') })).toBe('format')
    expect(await code({ exclude: ['247'] })).toBe('format')
    ytDlp = join(dir, 'missing')
    expect(await code({ refresh: true })).toBe('ytdlp')
    expect(alive()).toBe(0)
  })

  it('швидкий старт називає проєкт і порожню папку за відео, але не чіпає ручну назву', async () => {
    answer()
    const project = await projects.quickStart(LINK)
    expect(project).toMatchObject({ name: 'YouTube dQw4w9WgXcQ', autoName: true })
    await streams.resolve(request(project))
    await vi.waitFor(() => expect(projects.get(project.id).folder).toBe(join(dir, 'root', 'Нічний заїзд фінал')))
    expect(projects.get(project.id).name).toBe('Нічний заїзд: фінал?')
    expect(readdirSync(join(dir, 'root'))).toEqual(['Нічний заїзд фінал'])

    const second = await projects.quickStart(LINK)
    projects.update(second.id, { name: 'Моє' })
    await streams.resolve(request(second, { playerId: 'p2' }))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(projects.get(second.id).name).toBe('Моє')
  })

  it('папку з файлами не перейменовує', async () => {
    answer()
    const project = await projects.quickStart(LINK)
    writeFileSync(join(project.folder, 'моє.txt'), '')
    await streams.resolve(request(project))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(projects.get(project.id)).toMatchObject({ name: 'Нічний заїзд: фінал?', folder: project.folder })
  })
})
