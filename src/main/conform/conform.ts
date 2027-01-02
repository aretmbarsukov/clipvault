import { t } from '@shared/i18n'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { chooseStream, shortSide, sizeLabel, tierOf, type DownloadWish, type StreamChoice } from '@shared/quality'
import type { CookiesBrowser, LogLine, Settings, VideoMeta } from '@shared/types'
import { watchUrl } from '@shared/youtube'
import { renameWithRetry, writeFileAtomic } from '../json-file'
import { buildProbeArgs, parseProbe, type Probe } from '../services/ffmpeg'
import type { RunOptions, RunResult } from '../services/process'
import { buildChunkArgs, explainError, isProgressLine, parseProgress } from '../services/ytdlp'
import { containerStart, correlateAudio, FRAME_HEIGHT, FRAME_WIDTH, isPlausible, matchFrames, PCM_RATE, resolveOrigin, type SyncMethod } from './align'
import { findCached, rangeKey, type CacheEntry, type ChunkRequest } from './cache'
import { planRanges, type Range } from './ranges'

export type Tool = 'yt-dlp' | 'ffmpeg' | 'ffprobe'
/** Запускає програму так, щоб її можна було зупинити. Після зупинки кидає виняток. */
export type Exec = (tool: Tool, args: string[], options?: RunOptions) => Promise<RunResult>

/** fatal: та сама помилка спіткає й решту кліпів. */
export class ConformError extends Error {
  constructor(
    message: string,
    readonly fatal = false
  ) {
    super(message)
  }
}

export interface ChunkInput {
  videoId: string
  meta: VideoMeta | null
  wish: DownloadWish
  noAudio: boolean
  /** Кліп перекодовується, тож більший кадр з кешу можна зменшити локально. */
  canConvert: boolean
  cookies: CookiesBrowser
  toneMapping: boolean
  clip: Range
  /** Решта кліпів цього відео, які чекають на ті самі налаштування. */
  batch: Range[]
}

export interface Chunk {
  path: string
  probe: Probe
  /** Момент ролика, який відповідає початку файлу. */
  originSec: number
  sync: SyncMethod
  from: 'youtube' | 'proxy'
  /** Потік, який мав би бути за налаштуваннями: за ним рахується розмір готового кліпу. */
  choice: StreamChoice | null
}

interface Deps {
  /** Кеш лежить поруч із проєктами, тобто на диску, де для відео є місце. */
  dir: () => string
  settings: () => Settings
  log: (line: LogLine) => void
  /** Свіжий список форматів. null, якщо YouTube не відповів. */
  refresh: (videoId: string, cookies: CookiesBrowser, signal: AbortSignal) => Promise<VideoMeta | null>
  /** Легка копія всього відео після AI-розбору. */
  proxy: (videoId: string) => Promise<string | null>
  /** Паузи перед повторами, мс. */
  backoffMs?: number[]
}

export interface Progress {
  exec: Exec
  signal: AbortSignal
  onPercent: (percent: number) => void
}

const INDEX = 'conform_cache.json'
const TEMP_PREFIX = 'tmp_conform_'
const CHUNK_NAME = /^c_[0-9a-f]{16}\.(mkv|mp4)$/
const LIMIT_BYTES = 20 * 1024 ** 3
const KEEP_MS = 7 * 24 * 3600_000
/** Скільки шукаємо в обидва боки від очікуваного початку. */
const SEARCH_SEC = 6
const AUDIO_SEC = 8
const FRAMES_SEC = 3
const FRAME_RATE = 30

/**
 * Оригінали для кліпів і фінального рендеру: спершу те, що вже є на диску, і лише потім YouTube.
 * Кожен скачаний шматок має перевірений час початку, тож різ не залежить від того, що записав контейнер.
 */
export class Conform {
  private loaded: { dir: string; entries: CacheEntry[] } | null = null
  private readonly busy = new Set<string>()

  constructor(private readonly deps: Deps) {}

  dir(): string {
    return this.deps.dir()
  }

  private async entries(): Promise<CacheEntry[]> {
    const dir = this.deps.dir()
    if (this.loaded?.dir === dir) return this.loaded.entries
    const raw = await readFile(join(dir, INDEX), 'utf8').then((text) => JSON.parse(text) as unknown).catch(() => null)
    const saved = Array.isArray((raw as { entries?: unknown } | null)?.entries) ? (raw as { entries: CacheEntry[] }).entries : []
    const entries: CacheEntry[] = []
    for (const entry of saved) {
      if (!CHUNK_NAME.test(String(entry?.file))) continue
      const info = await stat(join(dir, entry.file)).catch(() => null)
      if (info?.size === entry.bytes) entries.push(entry)
    }
    this.loaded = { dir, entries }
    return entries
  }

  private async store(entries: CacheEntry[]): Promise<void> {
    const dir = this.deps.dir()
    this.loaded = { dir, entries }
    await mkdir(dir, { recursive: true })
    await writeFileAtomic(join(dir, INDEX), JSON.stringify({ version: 1, entries }, null, 1))
  }

  private info(text: string): void {
    this.deps.log({ text: `▸ ${text}`, transient: false })
  }

  private request(input: ChunkInput, choice: StreamChoice | null, range: Range = input.clip): ChunkRequest {
    return { videoId: input.videoId, wish: input.wish, choice, range, noAudio: input.noAudio, canConvert: input.canConvert }
  }

  /** Потік, який дістався б кліпу за цими налаштуваннями. */
  choose(input: Pick<ChunkInput, 'meta' | 'wish' | 'toneMapping'>): StreamChoice | null {
    return chooseStream(input.meta?.streams ?? [], input.wish, input.toneMapping)
  }

  /** Що з цих кліпів уже лежить на диску. */
  async local(input: Omit<ChunkInput, 'clip' | 'batch' | 'cookies'>, clip: Range): Promise<'cache' | 'proxy' | null> {
    const full = { ...input, clip, batch: [], cookies: 'none' as const }
    const choice = this.choose(full)
    if (findCached(await this.entries(), this.request(full, choice))) return 'cache'
    return (await this.proxyFor(full, choice)) ? 'proxy' : null
  }

  /** 720p копії досить, коли просили саме 720p. */
  private async proxyFor({ videoId, wish, noAudio }: ChunkInput, choice: StreamChoice | null, exec?: Exec): Promise<{ path: string; probe: Probe } | null> {
    if (wish.quality !== '720' || (wish.color === 'hdr' && choice?.stream.range !== 'SDR')) return null
    const proxy = await this.inspectProxy(videoId, exec)
    if (!proxy) return null
    const { media } = proxy.probe
    const good = tierOf(media) >= 720 && (noAudio || media.audioCodec !== null) && (media.hdr === null || wish.color === 'sdr') && (!choice || media.fps >= choice.stream.fps - 1)
    return good ? proxy : null
  }

  private readonly proxies = new Map<string, Probe>()

  /** Параметри легкої копії. Без exec відповідає лише тим, що вже відомо. */
  async inspectProxy(videoId: string, exec?: Exec): Promise<{ path: string; probe: Probe } | null> {
    const path = await this.deps.proxy(videoId)
    const info = path && (await stat(path).catch(() => null))
    if (!path || !info) return null
    const key = `${path}|${info.size}|${info.mtimeMs}`
    const probe = this.proxies.get(key) ?? (exec ? await this.probe(exec, path).catch(() => null) : null)
    if (probe) this.proxies.set(key, probe)
    return probe && { path, probe }
  }

  async acquire(input: ChunkInput, progress: Progress): Promise<Chunk> {
    let meta = input.meta
    if (!meta?.streams.length) meta = (await this.deps.refresh(input.videoId, input.cookies, progress.signal)) ?? meta
    const current = { ...input, meta }
    const choice = this.choose(current)
    if (meta?.streams.length && !choice) throw new ConformError(noSdrMessage())

    const cached = findCached(await this.entries(), this.request(current, choice))
    if (cached) {
      const path = join(this.deps.dir(), cached.file)
      const probe = await this.probe(progress.exec, path).catch(() => null)
      if (probe) {
        cached.usedAt = Date.now()
        this.info(t('Шматок уже на диску, повторне скачування не потрібне ({0})', sizeLabel(cached)))
        return { path, probe, originSec: cached.originSec, sync: cached.sync, from: 'youtube', choice }
      }
      await this.forget([cached])
    }
    const proxy = await this.proxyFor(current, choice, progress.exec)
    if (proxy) {
      this.info(t('Ріжемо з легкої копії {0}, без звернення до YouTube', sizeLabel(proxy.probe.media)))
      return { path: proxy.path, probe: proxy.probe, originSec: containerStart(proxy.probe), sync: 'container', from: 'proxy', choice }
    }
    return this.fetch(current, choice, progress)
  }

  private async fetch(input: ChunkInput & { meta: VideoMeta | null }, first: StreamChoice | null, progress: Progress): Promise<Chunk> {
    const durationSec = input.meta?.durationSec ?? null
    const plan = planRanges([input.clip, ...input.batch], durationSec)
    const range = plan.ranges.find((r) => r.startSec <= input.clip.startSec && r.endSec >= input.clip.endSec) ?? plan.ranges[0]!
    this.info(
      plan.full
        ? t('Потрібна більша частина відео, тому качаємо його одним файлом')
        : t('Відрізок {0}–{1} с із запасом, разом у плані: {2}', range.startSec.toFixed(1), range.endSec.toFixed(1), plan.ranges.length)
    )
    const dir = this.deps.dir()
    const temp = join(dir, `${TEMP_PREFIX}${randomUUID().slice(0, 8)}`)
    this.busy.add(temp)
    try {
      await mkdir(temp, { recursive: true })
      let { file, choice } = await this.download(input, first, plan.full ? null : range, temp, 'mkv', progress)
      let found = await this.locate(input, file, plan.full ? null : range, 'mkv', temp, progress)
      if (found.method === 'none') {
        this.info(t('Час початку шматка не підтверджено. Качаємо його ще раз з іншим контейнером'))
        await rm(file, { force: true })
        ;({ file, choice } = await this.download(input, choice, range, temp, 'mp4', progress))
        found = await this.locate(input, file, range, 'mp4', temp, progress)
        if (found.method === 'container') found = { ...found, method: 'none' }
      }
      const { probe, originSec, method } = found
      const startMs = Math.max(probe.videoStartMs, probe.audioStartMs ?? -Infinity)
      const entry: CacheEntry = {
        key: rangeKey(this.request(input, choice, range)),
        file: '',
        videoId: input.videoId,
        // Запасний варіант міг дати інший потік, тоді номер обраного сюди не підходить.
        streamId: choice && shortSide(choice.stream) === shortSide(probe.media) ? choice.stream.id : '',
        width: probe.media.width,
        height: probe.media.height,
        fps: probe.media.fps,
        range: probe.media.hdr ?? 'SDR',
        audio: probe.media.audioCodec !== null,
        originSec,
        startSec: originSec + Math.max(0, startMs - probe.startMs) / 1000,
        endSec: originSec + (probe.durationMs ?? (range.endSec - range.startSec) * 1000) / 1000,
        sync: method,
        bytes: (await stat(file)).size,
        usedAt: Date.now()
      }
      this.checkLength(entry, input.clip, durationSec)
      entry.file = `c_${entry.key}.${file.endsWith('.mp4') ? 'mp4' : 'mkv'}`
      const path = join(dir, entry.file)
      await rm(path, { force: true })
      await renameWithRetry(file, path)
      await this.store([...(await this.entries()).filter((e) => e.file !== entry.file), entry])
      await this.trim(entry.file)
      return { path, probe, originSec, sync: method, from: 'youtube', choice }
    } finally {
      await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch(() => {})
      this.busy.delete(temp)
    }
  }

  /** Обрив мережі ffmpeg інколи вважає кінцем відео й завершується без помилки. */
  private checkLength(entry: CacheEntry, clip: Range, durationSec: number | null): void {
    const wanted = Math.min(clip.endSec, durationSec ?? clip.endSec)
    if (entry.endSec < wanted - 1) {
      throw new ConformError(t('Завантаження обірвалося: {0} с замість {1} с. Спробуйте докачати', Math.max(0, Math.round(entry.endSec - clip.startSec)), Math.round(wanted - clip.startSec)))
    }
  }

  /** Точний номер потоку, тоді свіжий список форматів, тоді загальні умови без номера. */
  private async download(input: ChunkInput, first: StreamChoice | null, range: Range | null, temp: string, container: 'mkv' | 'mp4', { exec, signal, onPercent }: Progress): Promise<{ file: string; choice: StreamChoice | null }> {
    const backoff = this.deps.backoffMs ?? [2000, 6000]
    let choice = first
    let vertical = input.meta?.vertical ?? false
    for (let attempt = 0; ; attempt++) {
      const args = buildChunkArgs(watchUrl(input.videoId), {
        section: range,
        wish: input.wish,
        format: { vertical, noAudio: input.noAudio, toneMapping: input.toneMapping, streamId: attempt < 2 ? choice?.stream.id : undefined },
        cookies: input.cookies,
        ffmpegPath: this.deps.settings().ffmpegPath,
        tempName: 'chunk',
        container
      })
      this.info(`yt-dlp ${args.map((arg) => (/[\s;,]/.test(arg) ? `"${arg}"` : arg)).join(' ')}`)
      const lengthMs = range ? (range.endSec - range.startSec) * 1000 : 1
      // Повний файл качається двома потоками: спершу відео, потім звук.
      let stream = 0
      let last = 0
      const { code, lines } = await exec('yt-dlp', args, {
        cwd: temp,
        onLine: (line) => {
          this.deps.log({ text: line, transient: isProgressLine(line) })
          const percent = parseProgress(line, lengthMs)
          if (percent === null) return
          if (!range && percent < last - 20) stream++
          last = percent
          onPercent(range || input.noAudio ? percent : stream === 0 ? percent * 0.9 : 90 + percent * 0.09)
        }
      })
      const file = (await readdir(temp)).find((name) => name.startsWith('chunk.') && /\.(mkv|mp4|webm)$/.test(name))
      if (code === 0 && file) return { file: join(temp, file), choice }
      const { message, fatal } = code === 0 ? { message: t('yt-dlp завершився, але файл не створено. Подробиці в лозі'), fatal: false } : explainError(lines)
      const pause = backoff[attempt]
      if (fatal || pause === undefined) throw new ConformError(message, fatal)
      this.info(t('{0}. Оновлюємо список форматів і пробуємо ще раз', message))
      for (const name of await readdir(temp)) await rm(join(temp, name), { recursive: true, force: true })
      await sleep(pause, undefined, { signal }).catch(() => {})
      const fresh = await this.deps.refresh(input.videoId, input.cookies, signal)
      if (fresh?.streams.length) {
        choice = this.choose({ ...input, meta: fresh }) ?? choice
        vertical = fresh.vertical
      }
    }
  }

  private async probe(exec: Exec, path: string): Promise<Probe> {
    const { code, stdout } = await exec('ffprobe', buildProbeArgs(path), { captureStdout: true })
    const probe = code === 0 ? parseProbe(stdout) : null
    if (!probe) throw new ConformError(t('Файл пошкоджений або не містить відео'))
    return probe
  }

  /** Три способи за надійністю: звук, кадри, час контейнера. Перші два потребують легкої копії. */
  private async locate(input: ChunkInput, file: string, range: Range | null, container: 'mkv' | 'mp4', temp: string, { exec, signal }: Progress): Promise<{ probe: Probe; originSec: number; method: SyncMethod }> {
    const probe = await this.probe(exec, file)
    const startSec = containerStart(probe)
    if (!range) return { probe, originSec: startSec, method: 'container' }
    // MP4 ставить нуль на запитану точку, решту ховає за списком монтажу.
    const containerSec = container === 'mp4' ? range.startSec + startSec : startSec
    const plausible = isPlausible(containerSec, range.startSec)
    const guess = plausible ? containerSec : range.startSec - 2.5
    const search = plausible ? SEARCH_SEC : SEARCH_SEC + 2.5
    const proxy = await this.deps.proxy(input.videoId)
    const reference = proxy ? { path: proxy, guess, search } : null
    // Невдала звірка не псує завантаження, а от зупинку користувачем ковтати не можна.
    const ignore = (error: unknown): null => {
      if (signal.aborted) throw error
      return null
    }
    const audio = reference && probe.audioStartMs !== null ? await this.listen(exec, file, probe, reference, temp).catch(ignore) : null
    const frames = reference && (!audio || audio.confidence < 0.35) ? await this.look(exec, file, probe, reference, temp).catch(ignore) : null
    const { originSec, method } = resolveOrigin({ requestedSec: range.startSec, containerSec, audio, frames })
    const how = { audio: t('звук'), frames: t('кадри'), container: t('час у файлі'), none: t('не підтверджено') }[method]
    this.info(t('Початок шматка: {0} с ({1}){2}', originSec.toFixed(3), how, audio ? `, ${t('збіг звуку {0}%', Math.round(audio.confidence * 100))}` : ''))
    return { probe, originSec, method }
  }

  private async listen(exec: Exec, file: string, probe: Probe, { path, guess, search }: Reference, temp: string): Promise<{ startSec: number; confidence: number } | null> {
    const inside = (Math.max(probe.videoStartMs, probe.audioStartMs!) - probe.startMs) / 1000 + 0.3
    const length = Math.min(AUDIO_SEC, (probe.durationMs ?? 0) / 1000 - inside - 0.2)
    if (length < 2) return null
    const from = Math.max(0, guess + inside - search)
    const pcm = async (input: string, startSec: number, seconds: number, name: string): Promise<Float32Array | null> => {
      const output = join(temp, name)
      const args = ['-y', '-hide_banner', '-loglevel', 'error', '-ss', startSec.toFixed(3), '-i', input, '-t', seconds.toFixed(3), '-map', '0:a:0', '-ac', '1', '-af', `aresample=${PCM_RATE}:async=1:first_pts=0`, '-c:a', 'pcm_s16le', '-f', 's16le', output]
      if ((await exec('ffmpeg', args)).code !== 0) return null
      const data = await readFile(output)
      return Float32Array.from({ length: data.length >> 1 }, (_, i) => data.readInt16LE(i * 2) / 32768)
    }
    const template = await pcm(file, inside, length, 'chunk.pcm')
    const reference = template && (await pcm(path, from, guess + inside + search - from + length, 'proxy.pcm'))
    const found = reference && correlateAudio(reference, template)
    return found ? { startSec: from + found.offsetSec - inside, confidence: found.confidence } : null
  }

  private async look(exec: Exec, file: string, probe: Probe, { path, guess, search }: Reference, temp: string): Promise<{ startSec: number; confidence: number } | null> {
    const inside = (probe.videoStartMs - probe.startMs) / 1000
    const length = Math.min(FRAMES_SEC, (probe.durationMs ?? 0) / 1000 - inside)
    if (length < 1) return null
    const from = Math.max(0, guess + inside - search)
    const frames = async (input: string, startSec: number, seconds: number, name: string): Promise<Buffer | null> => {
      const output = join(temp, name)
      const args = ['-y', '-hide_banner', '-loglevel', 'error', '-ss', startSec.toFixed(3), '-i', input, '-t', seconds.toFixed(3), '-map', '0:v:0', '-vf', `fps=${FRAME_RATE}:start_time=0,scale=${FRAME_WIDTH}:${FRAME_HEIGHT}:flags=area,format=gray`, '-f', 'rawvideo', output]
      return (await exec('ffmpeg', args)).code === 0 ? readFile(output) : null
    }
    const template = await frames(file, inside, length, 'chunk.gray')
    const reference = template && (await frames(path, from, guess + inside + search - from + length, 'proxy.gray'))
    const found = reference && matchFrames(reference, template, 3)
    return found ? { startSec: from + found.offsetFrames / FRAME_RATE - inside, confidence: found.confidence } : null
  }

  // ---------- Місце на диску ----------

  private async forget(entries: CacheEntry[]): Promise<void> {
    for (const { file } of entries) await rm(join(this.deps.dir(), file), { force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {})
    await this.store((await this.entries()).filter((e) => !entries.includes(e)))
  }

  /** Проєкт очищено: його оригінали більше не потрібні. */
  async drop(videoIds: string[]): Promise<void> {
    const entries = (await this.entries()).filter((e) => videoIds.includes(e.videoId))
    if (entries.length) await this.forget(entries)
    // Разом з останнім шматком зникає й порожня папка кешу.
    if (!(await this.entries()).length) await this.clear()
  }

  /** Давно не потрібні шматки зникають самі. Щойно скачаний лишається за будь-якого ліміту. */
  private async trim(keep: string | null): Promise<void> {
    const entries = [...(await this.entries())].sort((a, b) => b.usedAt - a.usedAt)
    let total = 0
    const old = entries.filter((entry) => {
      total += entry.bytes
      return entry.file !== keep && (total > LIMIT_BYTES || Date.now() - entry.usedAt > KEEP_MS)
    })
    if (old.length) await this.forget(old)
  }

  /** Прибирає залишки після аварійного завершення. Чіпає лише власні імена файлів. */
  async prune(): Promise<void> {
    const dir = this.deps.dir()
    const known = new Set((await this.entries()).map((e) => e.file))
    for (const name of await readdir(dir).catch(() => [])) {
      const path = join(dir, name)
      const isLeftover = name.startsWith(TEMP_PREFIX) ? !this.busy.has(path) : CHUNK_NAME.test(name) && !known.has(name)
      if (isLeftover) await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {})
    }
    await this.trim(null)
  }

  async storage(): Promise<{ files: number; bytes: number }> {
    const entries = await this.entries()
    return { files: entries.length, bytes: entries.reduce((sum, e) => sum + e.bytes, 0) }
  }

  async clear(): Promise<void> {
    await this.forget([...(await this.entries())])
    await this.prune()
    const dir = this.deps.dir()
    if (!this.busy.size && (await readdir(dir).catch(() => [])).every((name) => name === INDEX)) await rm(dir, { recursive: true, force: true }).catch(() => {})
    this.loaded = null
  }
}

interface Reference {
  path: string
  guess: number
  search: number
}

export const noSdrMessage = (): string => t('У цьому відео немає SDR-версії. Оберіть «Сумісний SDR», і HDR буде переведено у звичайні кольори')

export const cacheDir = (rootDir: string): string => join(rootDir, '.clipvault-cache')
