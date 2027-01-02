import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_EXPORT } from '@shared/edl'
import { DEFAULT_OPTIONS, type Settings } from '@shared/types'
import { clipPath, measureFolder } from '../src/main/folders'
import { JsonFile } from '../src/main/json-file'
import { clipBaseName, safeName, uniqueName } from '../src/main/naming'
import { createLineSplitter, run } from '../src/main/services/process'
import { Projects } from '../src/main/projects'
import { toProjects, toSettings } from '../src/main/sanitize'
import { Capabilities } from '../src/main/services/capabilities'
import { buildEncodeArgs, createProgressReader, parseProbe, planProcessing, reducedFps, type Probe } from '../src/main/services/ffmpeg'
import { buildChunkArgs, explainError, explainFfmpegError, parseProgress } from '../src/main/services/ytdlp'

let dir: string
let opened: JsonFile<unknown>[]
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'clipvault-'))
  opened = []
  return async () => {
    // Відкладений запис має завершитися раніше, ніж зникне папка.
    await Promise.all(opened.map((file) => file.flush()))
    await rm(dir, { recursive: true, force: true })
  }
})

const fail = (error: Error): void => {
  throw error
}

describe('імена', () => {
  it('прибирає все, що забороняє Windows', () => {
    expect(safeName('  a<b>:"c/d\\e|f?*. ', 80)).toBe('a b c d e f')
    expect(safeName('..\\..\\windows', 80)).toBe('windows')
    expect(safeName('CON', 80)).toBe('_CON')
    expect(safeName('nul.txt', 80)).toBe('_nul.txt')
    expect(safeName('???', 80, 'Проєкт')).toBe('Проєкт')
    expect(safeName('я'.repeat(200), 80)).toHaveLength(80)
  })
  it('уникає колізій', () => {
    const taken = new Set(['a', 'a (2)'])
    expect(uniqueName('a', '', (n) => taken.has(n))).toBe('a (3)')
  })
  it('складає ім’я кліпу', () => {
    const clip = { startMs: 133_000, endMs: 186_000, label: '' }
    expect(clipBaseName(clip)).toBe('02.13-03.06')
    expect(clipBaseName({ ...clip, label: 'entry: drift?' })).toBe('02.13-03.06 entry drift')
  })
  it('не випускає шлях за межі проєкту', () => {
    expect(() => clipPath({ folder: dir }, '../evil.mp4')).toThrow()
    expect(() => clipPath({ folder: dir }, '.')).toThrow()
  })
})

describe('JsonFile', () => {
  it('зберігає останнє значення й відновлюється після пошкодження', async () => {
    const path = join(dir, 'data.json')
    const file = new JsonFile<unknown>(path, fail, 5)
    file.schedule(() => ({ n: 1 }))
    file.schedule(() => ({ n: 2 }))
    await file.flush()
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ n: 2 })
    expect(await new JsonFile(path, fail).load()).toEqual({ data: { n: 2 }, recovered: false })

    await writeFile(path, '{"n": 3')
    expect(await new JsonFile(path, fail).load()).toEqual({ data: { n: 2 }, recovered: true })
    expect((await readdir(dir)).some((name) => name.includes('.corrupt-'))).toBe(true)
  })
  it('перший запуск не є помилкою', async () => {
    expect(await new JsonFile(join(dir, 'none.json'), fail).load()).toEqual({ data: null, recovered: false })
  })
})

describe('Projects', () => {
  const settings = (): Settings => ({ language: 'uk', rootDir: join(dir, 'root'), ytDlpPath: '', ffmpegPath: '', encoder: 'auto', markMode: 'player', previewQuality: '720', cleanProxy: true, proxyQuality: '720', defaults: DEFAULT_OPTIONS, exportDefaults: DEFAULT_EXPORT })
  const trashed: string[] = []
  const make = (): Projects => {
    const file = new JsonFile<unknown>(join(dir, 'projects.json'), fail, 5)
    opened.push(file)
    return new Projects([], {
      file,
      emit: () => {},
      settings,
      trash: async (path) => {
        trashed.push(path)
        await rm(path)
      }
    })
  }

  /** Проєкт з одним «завантаженим» кліпом і одним чужим файлом. */
  async function withClip(projects: Projects) {
    const { id } = await projects.create({ name: 'Drift: edit?', note: '', folder: null })
    const sourceId = projects.get(id).sources[0]!.id
    projects.updateSource(id, sourceId, { url: 'https://youtu.be/dQw4w9WgXcQ', timecodes: '0:10-0:20 a\n0:30-0:40 b' })
    const { folder } = projects.get(id)
    await writeFile(join(folder, 'clip.mp4'), Buffer.alloc(1000))
    await writeFile(join(folder, 'montage.prproj'), Buffer.alloc(500))
    projects.patchClip(id, { sourceId, clipId: '10000-20000' }, { status: 'done', fileName: 'clip.mp4', sizeBytes: 1000 })
    await projects.rescan(id)
    return { id, sourceId, folder }
  }

  it('створює окремі папки без колізій', async () => {
    const projects = make()
    const a = await projects.create({ name: 'Drift: edit?', note: '', folder: null })
    const b = await projects.create({ name: 'Drift: edit?', note: '', folder: null })
    expect(a.folder).toBe(join(dir, 'root', 'Drift edit'))
    expect(b.folder).toBe(join(dir, 'root', 'Drift edit (2)'))
    await expect(projects.create({ name: 'c', note: '', folder: a.folder })).rejects.toThrow('вже використовує')
  })

  it('очищення видаляє лише власні файли й зберігає історію', async () => {
    const projects = make()
    const { id, folder } = await withClip(projects)
    expect(projects.get(id).stats).toEqual({ bytes: 1500, files: 2 })
    expect(await projects.previewCleanup([id])).toMatchObject({ files: 1, bytes: 1000, foreignFiles: 1 })
    await projects.cleanup([id], 'trash')
    expect(trashed.at(-1)).toBe(join(folder, 'clip.mp4'))
    expect(await readdir(folder)).toEqual(['montage.prproj'])
    const project = projects.get(id)
    expect(project.status).toBe('cleaned')
    expect(project.sources[0]!.timecodes).toContain('0:10-0:20')
    expect(project.sources[0]!.clips.map((c) => c.status)).toEqual(['idle', 'idle'])

    await projects.remove(id, 'permanent')
    expect(await readdir(folder)).toEqual(['montage.prproj'])
    expect(projects.all()).toEqual([])
  })

  it('називає відео, вихідники яких після очищення нікому не потрібні', async () => {
    const projects = make()
    const add = async (...urls: string[]) => {
      const { id } = await projects.create({ name: 'p', note: '', folder: null })
      projects.updateSource(id, projects.get(id).sources[0]!.id, { url: urls[0]! })
      for (const url of urls.slice(1)) projects.addSource(id, url)
      return id
    }
    const a = await add('https://youtu.be/aaaaaaaaaaa', 'https://youtu.be/bbbbbbbbbbb')
    const b = await add('https://youtu.be/bbbbbbbbbbb')
    expect(projects.videosOnlyIn([a])).toEqual(['aaaaaaaaaaa'])
    expect(projects.videosOnlyIn([a, b])).toEqual(['aaaaaaaaaaa', 'bbbbbbbbbbb'])
    await projects.cleanup([b], 'trash')
    expect(projects.videosOnlyIn([a])).toEqual(['aaaaaaaaaaa', 'bbbbbbbbbbb'])
  })

  it('видалена вручну папка дає 0 без помилок', async () => {
    const projects = make()
    const { id, folder } = await withClip(projects)
    await rm(folder, { recursive: true })
    await projects.rescan(id)
    const project = projects.get(id)
    expect(project.stats).toEqual({ bytes: 0, files: 0 })
    expect(project.sources[0]!.clips[0]).toMatchObject({ fileName: null, status: 'idle' })
    expect(await measureFolder(folder)).toEqual({ bytes: 0, files: 0 })
  })

  it('зміна мітки не губить файл, а видалений рядок лишає кліп видимим', async () => {
    const projects = make()
    const { id, sourceId } = await withClip(projects)
    projects.updateSource(id, sourceId, { timecodes: '0:10-0:20 нова' })
    expect(projects.get(id).sources[0]!.clips).toMatchObject([{ label: 'нова', fileName: 'clip.mp4', orphan: false }])
    projects.updateSource(id, sourceId, { timecodes: '' })
    expect(projects.get(id).sources[0]!.clips).toMatchObject([{ fileName: 'clip.mp4', orphan: true }])
    expect(() => projects.updateSource(id, sourceId, { url: 'https://youtu.be/aaaaaaaaaaa' })).toThrow('вже є кліпи')
  })

  it('переживає перезапуск і ламані дані', async () => {
    const projects = make()
    const { id } = await withClip(projects)
    const copy = await projects.duplicate(id)
    expect(copy.sources[0]!.clips.every((c) => !c.fileName)).toBe(true)
    const restored = toProjects(JSON.parse(JSON.stringify({ projects: projects.all() })))
    expect(restored).toEqual(projects.all())
    expect(toProjects({ projects: [null, 5, { id: 'x' }, { id: 'y', folder: '/y', sources: [{}], status: '?' }] })).toHaveLength(1)
  })

  it('скачаний кліп стає слотом, а правки людини переживають перезапуск', async () => {
    const projects = make()
    const { id } = await withClip(projects)
    const [slot] = projects.get(id).montage.slots
    const clip = projects.get(id).sources[0]!.clips.find((c) => c.fileName)!
    expect(slot).toMatchObject({ clipId: clip.id, sourceStart: clip.startMs / 1000, sourceEnd: clip.endMs / 1000, speed: 1, enabled: true })
    projects.updateMontage(id, { slots: [{ ...slot, sourceStart: slot!.sourceStart + 0.3, speed: 0.5, videoId: 'aaaaaaaaaaa' }, { id: 'чужий' }], export: { size: '1440' } })
    projects.setMusic(id, { path: '/m/трек.mp3', name: 'трек' })
    const saved = projects.get(id).montage
    // Підмінити відео через вікно не можна, так само як і додати слот.
    expect(saved.slots).toEqual([{ ...slot, sourceStart: slot!.sourceStart + 0.3, speed: 0.5 }])
    expect(saved.export).toEqual({ ...DEFAULT_EXPORT, size: '1440' })
    expect(toProjects(JSON.parse(JSON.stringify({ projects: projects.all() })))[0]!.montage).toEqual(saved)
  })

  it('некоректні межі слота не приймаються', async () => {
    const projects = make()
    const { id } = await withClip(projects)
    const [slot] = projects.get(id).montage.slots
    projects.updateMontage(id, { slots: [{ ...slot, sourceStart: 50, sourceEnd: 10 }] })
    expect(projects.get(id).montage.slots).toEqual([slot])
  })
})

describe('налаштування з попередніх версій', () => {
  const base: Settings = { language: 'uk', rootDir: '/r', ytDlpPath: '', ffmpegPath: '', encoder: 'auto', markMode: 'player', previewQuality: '720', cleanProxy: true, proxyQuality: '720', defaults: DEFAULT_OPTIONS, exportDefaults: DEFAULT_EXPORT }
  it('старий вибір HDR зберігається, решта отримує «Сумісний SDR»', () => {
    const color = (defaults: object): string => toSettings({ defaults }, base).defaults.color
    expect(color({ preferSdr: false, keepHdr: true })).toBe('hdr')
    expect(color({ preferSdr: true })).toBe('sdr')
    expect(color({ preferSdr: false, keepHdr: false })).toBe('sdr')
    expect(toSettings({ exportDefaults: { size: '2160', fps: 'x', customMbps: 9999 } }, base).exportDefaults).toMatchObject({ size: '2160', fps: 'auto', customMbps: 200 })
  })
})

describe('yt-dlp та ffmpeg', () => {
  const probe = (media: Partial<Probe['media']>, pixelFormat = 'yuv420p'): Probe => ({
    media: { width: 3840, height: 2160, codec: 'h264', bitDepth: 8, fps: 30, hdr: null, audioCodec: 'aac', ...media },
    pixelFormat,
    transfer: media.hdr === 'PQ' ? 'smpte2084' : media.hdr ? 'arib-std-b67' : 'bt709',
    fullRange: false,
    startMs: 0,
    durationMs: 10_000,
    videoStartMs: 0,
    audioStartMs: 0
  })
  const hlg = probe({ codec: 'av1', bitDepth: 10, hdr: 'HLG', audioCodec: 'opus' }, 'yuv420p10le')

  it('завантажує шматок без перекодування й зберігає справжній час кадрів', () => {
    const chunk = { section: { startSec: 72.5, endSec: 113 }, wish: DEFAULT_OPTIONS, format: { vertical: false, noAudio: false, toneMapping: true, streamId: '337' }, cookies: 'firefox' as const, ffmpegPath: 'C:\\f f\\ffmpeg.exe', tempName: 'chunk', container: 'mkv' as const }
    const args = buildChunkArgs('https://www.youtube.com/watch?v=dQw4w9WgXcQ', chunk)
    expect(args).toContain('*72.5-113')
    expect(args).not.toContain('--force-keyframes-at-cuts')
    expect(args).toEqual(expect.arrayContaining(['--no-playlist', '--force-overwrites', 'chunk.%(ext)s', 'ffmpeg_o:-copyts -f matroska']))
    expect(args[args.indexOf('--ffmpeg-location') + 1]).toBe('C:\\f f\\ffmpeg.exe')
    expect(args[args.indexOf('--cookies-from-browser') + 1]).toBe('firefox')
    expect(args.slice(-2)).toEqual(['--', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'])
    expect(buildChunkArgs('x', { ...chunk, section: null })).not.toContain('--download-sections')
  })
  it('перекодовує лише те, що треба', () => {
    const same = { size: null, fps: null }
    const rough = { ...DEFAULT_OPTIONS, precise: false }
    expect(planProcessing(probe({}), rough, same)).toBe('copy')
    expect(planProcessing(probe({ audioCodec: 'opus' }), rough, same)).toBe('copy')
    expect(planProcessing(probe({}), DEFAULT_OPTIONS, same)).toBe('encode')
    expect(planProcessing(probe({}), rough, { ...same, size: { width: 1920, height: 1080 } })).toBe('encode')
    expect(planProcessing(probe({}), rough, { ...same, fps: '30' })).toBe('encode')
    expect(planProcessing(probe({ bitDepth: 10 }, 'yuv420p10le'), rough, same)).toBe('encode')
    expect(planProcessing(probe({ codec: 'vp9' }), rough, same)).toBe('encode')
    expect(planProcessing(probe({ codec: 'vp9', audioCodec: 'opus' }), { ...rough, h264: false }, same)).toBe('copy')
    expect(planProcessing(hlg, { ...rough, h264: false }, same)).toBe('encode')
    expect(planProcessing(hlg, { ...DEFAULT_OPTIONS, color: 'hdr' }, same)).toBe('copy')
  })
  it('«До 30 fps» бере кожен другий кадр і не чіпає кінематографічні 24 та 25', () => {
    expect([59.94, 60, 50, 29.97, 24].map((fps) => reducedFps(fps, '30'))).toEqual(['30000/1001', '30', '25', null, null])
    expect(reducedFps(60, 'auto')).toBeNull()
  })
  it('завжди кодує у 8 біт і ріже від початку файлу', () => {
    const request = { input: 'i', output: 'o', probe: { ...hlg, startMs: 20 }, cut: { offsetMs: 3000, durationMs: 5000 }, noAudio: false, frame: 'original' as const, size: null, fps: null }
    for (const encoder of ['cpu', 'nvenc', 'amf', 'qsv'] as const) {
      const args = buildEncodeArgs(request, encoder, 'zscale')
      expect(args[args.indexOf('-pix_fmt') + 1]).toMatch(/^(yuv420p|nv12)$/)
      expect(args.join(' ')).toContain('-ss 1.500 -i i -ss 1.500 -t 5.000')
      expect(args.join(' ')).toContain('tonemap=tonemap=hable:desat=0')
      expect(args).not.toContain('-level')
    }
    expect(buildEncodeArgs({ ...request, noAudio: true }, 'cpu', 'none')).toContain('-an')
  })
  it('обирає GPU лише після вдалого тесту й пам’ятає результат', async () => {
    const tried: string[] = []
    const runner = (working: string) => async (args: string[]) => {
      const encoder = args[args.indexOf('-c:v') + 1]!
      tried.push(encoder)
      return { code: encoder === working ? 0 : 1, stdout: '', lines: [], stalled: false }
    }
    const caps = new Capabilities()
    expect(await caps.encoder('ffmpeg', 'auto', runner('h264_amf'))).toBe('amf')
    expect(await caps.encoder('ffmpeg', 'auto', runner('h264_amf'))).toBe('amf')
    expect(tried).toEqual(['h264_nvenc', 'h264_amf'])
    expect(await caps.encoder('ffmpeg', 'nvenc', runner('h264_amf'))).toBe('cpu')
    expect(await caps.encoder('ffmpeg', 'cpu', runner('h264_amf'))).toBe('cpu')
  })
  it('читає ffprobe', () => {
    const json = JSON.stringify({
      streams: [
        { codec_type: 'video', codec_name: 'av1', pix_fmt: 'yuv420p10le', color_transfer: 'smpte2084', width: 3840, height: 2160, r_frame_rate: '60000/1001', avg_frame_rate: '60000/1001' },
        { codec_type: 'audio', codec_name: 'opus' }
      ],
      format: { start_time: '0.020000', duration: '11.001000' }
    })
    expect(parseProbe(json)).toMatchObject({ startMs: 20, durationMs: 11_001, media: { bitDepth: 10, fps: 59.94, hdr: 'PQ', audioCodec: 'opus' } })
    expect(parseProbe('{"streams":[]}')).toBeNull()
  })
  it('читає -progress', () => {
    const updates: number[] = []
    const read = createProgressReader((ms) => updates.push(ms))
    expect(['frame=10', 'fps=3.5', 'out_time_us=2500000', 'speed= 1.2x', 'progress=continue'].every(read)).toBe(true)
    expect(read('[libx264 @ 0x1] frame I:1')).toBe(false)
    expect(updates).toEqual([2500])
  })
  it('читає прогрес', () => {
    expect(parseProgress('frame= 10 fps=5 time=00:00:05.00 bitrate=1', 10_000)).toBe(50)
    expect(parseProgress('[download]  42.3% of 10MiB', 10_000)).toBe(42.3)
    expect(parseProgress('frame= 0 time=N/A', 10_000)).toBeNull()
  })
  it('пояснює типові помилки', () => {
    expect(explainError(['ERROR: [youtube] x: Sign in to confirm you’re not a bot.'])).toMatchObject({ fatal: true })
    expect(explainError(['ERROR: [youtube] x: Video unavailable'])).toMatchObject({ fatal: false, message: 'Відео недоступне або видалене' })
    expect(explainError(['ERROR: щось інше', 'хвіст']).message).toBe('щось інше')
    expect(explainFfmpegError(['[h264_amf @ 1] DLL amfrt64.dll failed to open', 'Error while opening encoder', 'Conversion failed!', 'progress=end']).message).toContain('Error while')
  })
  it('ділить потік на рядки за \\r та \\n', () => {
    const lines: string[] = []
    const splitter = createLineSplitter((line) => lines.push(line))
    splitter.push('a\r\nb')
    splitter.push('c\rd\n')
    splitter.push('e')
    splitter.end()
    expect(lines).toEqual(['a', 'bc', 'd', 'e'])
  })
})

it('завершення процесу зупиняє і його нащадків', async () => {
  const child = "setInterval(() => {}, 1000)"
  const parent = `const c = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}]); console.log(c.pid); ${child}`
  let pid = 0
  const handle = run(process.execPath, ['-e', parent], { onLine: (line) => (pid = Number(line)) })
  while (!pid) await new Promise((resolve) => setTimeout(resolve, 20))
  await handle.kill()
  // Зомбі ще мить може існувати, тому чекаємо недовго.
  const alive = (): boolean => {
    try {
      return process.kill(pid, 0)
    } catch {
      return false
    }
  }
  for (let i = 0; i < 100 && alive(); i++) await new Promise((resolve) => setTimeout(resolve, 20))
  expect(alive()).toBe(false)
})

it('папка tmp не враховується в розмірі', async () => {
  await mkdir(join(dir, '.clipvault-tmp'))
  await writeFile(join(dir, '.clipvault-tmp', 'part'), 'x')
  expect(await measureFolder(dir)).toEqual({ bytes: 0, files: 0 })
})
