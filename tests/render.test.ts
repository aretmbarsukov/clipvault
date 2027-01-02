import { execFile, execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_EXPORT, type EdlSlot, type ExportOptions } from '@shared/edl'
import { DEFAULT_OPTIONS, type DownloadOptions, type Settings } from '@shared/types'
import { Conform } from '../src/main/conform/conform'
import { JsonFile } from '../src/main/json-file'
import { Projects } from '../src/main/projects'
import { buildFinalArgs, buildSlotArgs } from '../src/main/render/args'
import { Capabilities } from '../src/main/services/capabilities'
import { concatList, parseProbe, type Probe } from '../src/main/services/ffmpeg'
import { Tasks } from '../src/main/tasks'
import { createFixture, inspectClip, type Fixture, type Scenario } from './fixture/setup'

const probeOf = (media: Partial<Probe['media']> = {}): Probe => ({
  media: { width: 3840, height: 2160, codec: 'vp9', bitDepth: 8, fps: 59.94, hdr: null, audioCodec: 'opus', ...media },
  pixelFormat: 'yuv420p', transfer: media.hdr ? 'arib-std-b67' : 'bt709', fullRange: false, startMs: 0, durationMs: 20_000, videoStartMs: 0, audioStartMs: 0
})

describe('команди рендеру', () => {
  const job = { input: 'c_1.mkv', output: 'n_0.mov', probe: probeOf(), offsetSec: 7.25, speed: 1, frames: 45, fps: 30, canvas: { width: 1080, height: 1920, fit: 'crop' as const }, tone: 'none' as const, cfrFlag: true }
  it('проміжний файл: один вхід, точне число кадрів, CFR, BT.709 і PCM замість AAC', () => {
    for (const encoder of ['cpu', 'nvenc', 'amf', 'qsv'] as const) {
      const args = buildSlotArgs(job, encoder)
      expect(args.filter((a) => a === '-i')).toHaveLength(1)
      expect(args.join(' ')).toContain('-frames:v 45 -fps_mode cfr')
      expect(args.join(' ')).toContain('-color_primaries bt709 -color_trc bt709 -colorspace bt709 -c:a pcm_s16le')
      expect(args.join(' ')).toContain('atrim=end_sample=72000')
      expect(args).not.toContain('aac')
      expect(args).not.toContain('-vsync')
      expect(args).not.toContain('-level')
    }
  })
  it('старий ffmpeg без -fps_mode лишається з фільтром fps', () => {
    const args = buildSlotArgs({ ...job, cfrFlag: false }, 'cpu').join(' ')
    expect(args).not.toContain('fps_mode')
    expect(args).toContain('fps=30:start_time=0')
  })
  it('час задано в секундах, тож 30 і 60 fps вирізають те саме місце', () => {
    const video = (fps: number): string => buildSlotArgs({ ...job, fps, frames: fps * 1.5 }, 'cpu').find((a) => a.startsWith('trim='))!
    expect(video(30).split(',').slice(0, 2)).toEqual(video(60).split(',').slice(0, 2))
  })
  it('німий кліп отримує тишу, HDR зменшується до tone mapping', () => {
    expect(buildSlotArgs({ ...job, probe: probeOf({ audioCodec: null }) }, 'cpu').join(' ')).toContain('-f lavfi -i anullsrc=r=48000:cl=stereo -map 0:v:0 -map 1:a:0')
    const filters = buildSlotArgs({ ...job, probe: probeOf({ hdr: 'HLG', bitDepth: 10 }), tone: 'zscale' }, 'cpu').find((a) => a.startsWith('trim='))!
    expect(filters.indexOf('scale=1080:1920')).toBeLessThan(filters.indexOf('tonemap'))
  })
  it('фінал: лише concat і музика, H.264 8-bit, AAC 192k 48 кГц, faststart', () => {
    const args = buildFinalArgs({ list: 'list.txt', output: 'o.mp4', music: 'm.mp3', sound: 'both', duck: true, frames: 90, fps: 30, mbps: 20, cfrFlag: true }, 'cpu').join(' ')
    expect(args).toContain('-f concat -safe 0 -i list.txt -stream_loop -1 -i m.mp3')
    expect(args).toContain('sidechaincompress')
    expect(args).toContain('loudnorm')
    expect(args).toContain('-profile:v high -pix_fmt yuv420p -preset fast -b:v 20M -maxrate 26M')
    expect(args).toContain('-c:a aac -b:a 192k -ar 48000 -movflags +faststart')
    expect(args).not.toContain('-level')
  })
})

const ytDlp = process.env.CLIPVAULT_TEST_YTDLP

describe.skipIf(!ytDlp)('рендер справжнім ffmpeg', () => {
  let dir: string
  let fixture: Fixture
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'clipvault-render-'))
    fixture = await createFixture(dir, ytDlp!)
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=f=300:d=3', join(dir, "трек 'о'.mp3")])
  }, 90_000)
  afterAll(async () => {
    fixture.server.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  interface Setup {
    /** Файл, який лежить у проєкті як готовий кліп усього відео. */
    ready?: string
    timecodes: string
    options?: Partial<DownloadOptions>
    montage?: Partial<ExportOptions>
    slots?: (slots: EdlSlot[]) => object[]
    music?: boolean
    capabilities?: Capabilities
  }
  async function setup(name: string, scenario: Scenario, { ready, timecodes, options = {}, montage = {}, slots = (all) => all, music = false, capabilities = new Capabilities() }: Setup) {
    const logs: string[] = []
    const settings = (): Settings => ({ language: 'uk', rootDir: join(dir, 'root'), ytDlpPath: fixture.command[scenario], ffmpegPath: '', encoder: 'auto', markMode: 'player', previewQuality: '720', cleanProxy: true, proxyQuality: '720', defaults: DEFAULT_OPTIONS, exportDefaults: DEFAULT_EXPORT })
    const projects = new Projects([], { file: new JsonFile<unknown>(join(dir, `p ${name}.json`), () => {}, 5), emit: () => {}, settings, trash: (path) => rm(path) })
    const log = ({ text }: { text: string }): void => void logs.push(text)
    const conform = new Conform({ dir: () => join(dir, `cache ${name}`), settings, log, refresh: async () => fixture.meta[scenario], proxy: async () => null, backoffMs: [10] })
    const tasks = new Tasks({ projects, capabilities, conform, settings, emit: () => {}, log })
    const { id, folder } = await projects.create({ name: `Ролик 'м' ${name}`, note: '', folder: null })
    const sourceId = projects.get(id).sources[0]!.id
    projects.updateOptions(id, options)
    projects.updateSource(id, sourceId, { url: 'https://youtu.be/dQw4w9WgXcQ', timecodes })
    projects.setMeta(id, sourceId, 'dQw4w9WgXcQ', fixture.meta[scenario])
    // Справжній файл кожного кліпу вирізаємо заздалегідь або лишаємо порожній, щоб рендер узяв оригінал.
    for (const clip of projects.get(id).sources[0]!.clips) {
      const fileName = `${clip.id}.mp4`
      if (ready) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-ss', String(clip.startMs / 1000), '-i', join(dir, ready), '-t', String((clip.endMs - clip.startMs) / 1000), '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', join(folder, fileName)])
      else writeFileSync(join(folder, fileName), 'x')
      projects.patchClip(id, { sourceId, clipId: clip.id }, { status: 'done', fileName, sizeBytes: 1, media: { width: ready ? 440 : 4, height: ready ? 248 : 4, codec: 'h264', bitDepth: 8, fps: 30, hdr: null, audioCodec: 'aac' } })
    }
    projects.updateMontage(id, { export: { aspect: '16:9', fps: '30', ...montage }, slots: slots(projects.get(id).montage.slots) })
    if (music) projects.setMusic(id, { path: join(dir, "трек 'о'.mp3"), name: 'трек' })
    const render = async () => {
      await tasks.renderMontage(id).catch((error: Error) => {
        throw new Error(`${error.message}\n${logs.join('\n')}`)
      })
      const [result] = projects.get(id).renders
      return { result: result!, path: join(folder, result!.fileName) }
    }
    return { projects, tasks, conform, id, folder, logs, render, downloads: () => logs.filter((l) => l.startsWith('▸ yt-dlp')) }
  }

  /** Початок кожного біпу, с. */
  async function beeps(path: string): Promise<number[]> {
    const { stdout } = await promisify(execFile)('ffmpeg', ['-loglevel', 'error', '-i', path, '-map', '0:a', '-af', 'highpass=f=900,lowpass=f=1100', '-ac', '1', '-ar', '48000', '-f', 's16le', '-'], { encoding: 'buffer', maxBuffer: 1 << 28 })
    const at = (i: number): number => Math.abs(stdout.readInt16LE(i * 2))
    const count = stdout.length / 2
    const found: number[] = []
    for (let i = 0; i < count; i++) if (at(i) > 2500 && i / 48_000 - (found.at(-1) ?? -1) > 0.3) found.push(i / 48_000)
    return found
  }

  it('двадцять п’ять склейок: жоден біп не з’їжджає, кадри й тривалість точні', async () => {
    const starts = Array.from({ length: 25 }, (_, i) => 2 + i)
    const t = await setup('drift', 'sdr', { ready: 'proxy.mp4', timecodes: starts.map((s) => `0:${String(s).padStart(2, '0')}.0-0:${String(s).padStart(2, '0')}.5`).join('\n'), montage: { sound: 'original' } })
    const { result, path } = await t.render()
    expect(t.downloads()).toEqual([])
    expect(result).toMatchObject({ media: { width: 1920, height: 1080, fps: 30, codec: 'h264', bitDepth: 8, hdr: null, audioCodec: 'aac' }, encoder: 'cpu', failedEncoder: null, durationSec: 12.5 })
    expect(result.sources).toEqual([{ tier: 248, fps: 30, hdr: false, tone: 'none', from: 'youtube', missed: '2160', count: 25 }])
    expect(await inspectClip(path)).toMatchObject({ count: 375, first: 60, last: 26 * 30 + 14 })
    const found = await beeps(path)
    expect(found).toHaveLength(25)
    for (const [i, at] of found.entries()) expect(Math.abs(at - i * 0.5)).toBeLessThan(0.015)
    expect((await readdir(t.folder)).some((n) => n.startsWith('.clipvault-tmp'))).toBe(false)
  })

  it('HDR-оригінал, зміна порядку, сповільнення й музика з приглушенням', async () => {
    const t = await setup('mix', 'hdrOnly', {
      timecodes: '0:10-0:11\n0:20-0:21',
      music: true,
      montage: { aspect: '9:16', fit: 'blur', fps: '60', sound: 'both' },
      slots: ([a, b]) => [{ ...b, speed: 0.5 }, { ...a, sourceStart: 10.5 }]
    })
    const { result } = await t.render()
    expect(result.media, t.logs.join('\n')).toMatchObject({ width: 1080, height: 1920, fps: 60, bitDepth: 8, hdr: null })
    expect(result.durationSec).toBe(2.5)
    expect(result.sources).toEqual([expect.objectContaining({ hdr: true, tone: 'zscale', count: 2 })])
    // Обидва слоти за один раз, а повторний рендер узагалі без мережі.
    expect(t.downloads()).toHaveLength(1)
    t.projects.updateMontage(t.id, { export: { size: '1080', aspect: '16:9', sound: 'music' } })
    const again = await t.render()
    expect(t.downloads()).toHaveLength(1)
    expect(again.result.media).toMatchObject({ width: 1920, height: 1080 })
    expect(again.result.fileName).not.toBe(result.fileName)
    expect(t.projects.get(t.id).renders).toHaveLength(2)
  })

  it('коли відеокарта відмовляє, рендер переходить на процесор і чесно про це каже', async () => {
    const capabilities = new Capabilities()
    capabilities.encoder = async () => 'nvenc'
    const t = await setup('gpu', 'sdr', { ready: 'silent.mp4', options: { noAudio: true }, timecodes: '0:10-0:11', capabilities })
    const { result } = await t.render()
    expect(result).toMatchObject({ encoder: 'cpu', failedEncoder: 'nvenc', media: { audioCodec: 'aac' } })
    expect(t.logs.some((l) => l.includes('Далі кодує процесор'))).toBe(true)
  })

  it('скасування прибирає проміжні файли й не чіпає готові', async () => {
    const t = await setup('cancel', 'sdr', { ready: 'proxy.mp4', timecodes: '0:02-0:20\n0:21-0:39', montage: { size: '2160' } })
    const before = await readdir(t.folder)
    const rendering = t.tasks.renderMontage(t.id)
    while (!t.logs.some((l) => l.startsWith('▸ ffmpeg'))) await new Promise((r) => setTimeout(r, 20))
    await new Promise((r) => setTimeout(r, 300))
    await t.tasks.cancel()
    await rendering
    expect(await readdir(t.folder)).toEqual(before)
    expect(t.projects.get(t.id).renders).toEqual([])
  })

  it('склеює частини з різних енкодерів: після відмови відеокарти посеред ролика готове не переробляється', async () => {
    const at = (name: string): string => join(dir, name)
    const probe = parseProbe(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', at('proxy.mp4')]).toString())!
    const job = { input: at('proxy.mp4'), probe, speed: 1, frames: 30, fps: 30, canvas: { width: 640, height: 360, fit: 'crop' as const }, tone: 'none' as const, cfrFlag: true }
    execFileSync('ffmpeg', buildSlotArgs({ ...job, output: at('e0.mov'), offsetSec: 5 }, 'cpu'), { stdio: 'ignore' })
    const other = buildSlotArgs({ ...job, output: at('e1.mov'), offsetSec: 9 }, 'cpu')
    execFileSync('ffmpeg', [...other.slice(0, -1), '-profile:v', 'main', '-refs', '1', '-coder', 'vlc', at('e1.mov')], { stdio: 'ignore' })
    writeFileSync(at('e.txt'), concatList([at('e0.mov'), at('e1.mov')]))
    execFileSync('ffmpeg', buildFinalArgs({ list: at('e.txt'), output: at('e.mp4'), music: null, sound: 'original', duck: false, frames: 60, fps: 30, mbps: 5, cfrFlag: true }, 'cpu'), { stdio: 'ignore' })
    expect(await inspectClip(at('e.mp4'))).toMatchObject({ count: 60, first: 150, last: 299 })
  })
})
