import { t } from '@shared/i18n'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { compatibilityIssues } from '@shared/media'
import { shortSide, tierOf, type DownloadWish, type Tone } from '@shared/quality'
import { ENCODER_LABELS, type AppEvent, type Clip, type ClipOrigin, type DownloadOptions, type EncoderId, type LogLine, type QueueState, type Settings } from '@shared/types'
import { ConformError, type Chunk, type Conform, type Exec } from './conform/conform'
import { clipPath, removeEmptyParent, TEMP_DIR } from './folders'
import { renameWithRetry } from './json-file'
import { clipBaseName, safeName, uniqueName } from './naming'
import { run, type RunHandle, type RunOptions, type RunResult } from './services/process'
import type { ClipRef, Projects } from './projects'
import type { Capabilities } from './services/capabilities'
import {
  buildCopyArgs,
  buildEncodeArgs,
  buildProbeArgs,
  createProgressReader,
  parseProbe,
  planProcessing,
  reducedFps,
  type ProcessRequest,
  type Probe
} from './services/ffmpeg'
import { explainFfmpegError } from './services/ytdlp'
import { ffmpegCommand, ffprobeCommand, toolCommands } from './tools'

/** wish діє лише для цього завантаження й не змінює налаштувань проєкту. */
export type ClipRequest = ClipRef & { wish?: Partial<DownloadWish> }

interface Job extends ClipRequest {
  projectId: string
}

interface Active {
  job: Job
  cancelled: boolean
  /** Перериває паузи й запити, коли жоден процес не працює. */
  abort: AbortController
  process: RunHandle | null
  /** Завершується, коли кліп повністю оброблено й тимчасові файли прибрано. */
  settled: Promise<void>
}

interface Deps {
  projects: Projects
  capabilities: Capabilities
  conform: Conform
  settings: () => Settings
  emit: (event: AppEvent) => void
  log: (line: LogLine) => void
  onProjectFinished: (projectId: string, done: number, failed: number) => void
  /** Машина, яку AI-розбір бачить у цьому відрізку. */
  carFolder: (videoId: string, clip: Clip) => Promise<string | null>
}

class Cancelled extends Error {}
class ClipError extends Error {
  constructor(
    message: string,
    readonly fatal = false
  ) {
    super(message)
  }
}

interface Processed {
  path: string
  probe: Probe
  tone: Tone
  encoder: EncoderId | null
  failedEncoder: EncoderId | null
}

const STALL_MS = 5 * 60_000
const seconds = (clip: Clip): { startSec: number; endSec: number } => ({ startSec: clip.startMs / 1000, endSec: clip.endMs / 1000 })

/** Обробляє кліпи строго по одному, навіть якщо в черзі кілька проєктів. */
export class DownloadQueue {
  private jobs: Job[] = []
  private active: Active | null = null
  private running = false
  private wake: (() => void) | null = null
  private tally = new Map<string, { done: number; failed: number }>()

  constructor(private readonly deps: Deps) {}

  state(): QueueState {
    const remaining: Record<string, number> = {}
    for (const job of [...(this.active ? [this.active.job] : []), ...this.jobs]) {
      remaining[job.projectId] = (remaining[job.projectId] ?? 0) + 1
    }
    return { activeProjectId: this.active?.job.projectId ?? this.jobs[0]?.projectId ?? null, remaining }
  }

  isBusy(projectId: string): boolean {
    return this.active?.job.projectId === projectId || this.jobs.some((j) => j.projectId === projectId)
  }

  private publish(): void {
    this.deps.emit({ type: 'queue', queue: this.state() })
  }

  enqueue(projectId: string, refs: ClipRequest[]): number {
    const isQueued = (ref: ClipRef): boolean =>
      [...(this.active && !this.active.cancelled ? [this.active.job] : []), ...this.jobs].some(
        (j) => j.projectId === projectId && j.sourceId === ref.sourceId && j.clipId === ref.clipId
      )
    const fresh = refs.filter((ref) => !isQueued(ref))
    for (const ref of fresh) {
      this.jobs.push({ projectId, ...ref })
      this.deps.projects.patchClip(projectId, ref, { status: 'queued', error: null })
    }
    this.publish()
    if (fresh.length) void this.loop()
    return fresh.length
  }

  /** Без projectId зупиняє все. Повертається, коли дерево процесів уже завершено. */
  async stop(projectId?: string): Promise<void> {
    const matches = (job: Job): boolean => projectId === undefined || job.projectId === projectId
    const dropped = this.jobs.filter(matches)
    this.jobs = this.jobs.filter((job) => !matches(job))
    for (const job of dropped) this.restore(job)
    const active = this.active
    if (active && matches(active.job)) {
      active.cancelled = true
      active.abort.abort()
      await active.process?.kill()
      await active.settled
    }
    this.wake?.()
    this.publish()
  }

  /** Повертає кліп до стану, який відповідає файлу на диску. */
  private restore(job: Job): void {
    const clip = this.deps.projects.findClip(job.projectId, job)?.clip
    if (clip) this.deps.projects.patchClip(job.projectId, job, { status: clip.fileName ? 'done' : 'idle', error: null })
  }

  private async loop(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      for (let job = this.jobs.shift(); job; job = this.jobs.shift()) {
        const { projectId } = job
        const outcome = await this.runJob(job)
        if (outcome !== 'skipped') {
          const tally = this.tally.get(projectId) ?? { done: 0, failed: 0 }
          if (outcome === 'done') tally.done++
          else tally.failed++
          this.tally.set(projectId, tally)
        }
        this.publish()
        if (!this.isBusy(projectId)) {
          const tally = this.tally.get(projectId)
          this.tally.delete(projectId)
          if (tally) this.deps.onProjectFinished(projectId, tally.done, tally.failed)
        }
        if (this.jobs.length && outcome !== 'skipped') await this.pause(projectId)
      }
    } finally {
      this.running = false
    }
  }

  private pause(projectId: string): Promise<void> {
    const seconds = this.deps.projects.all().find((p) => p.id === projectId)?.options.pauseSec ?? 0
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timer)
        this.wake = null
        resolve()
      }
      const timer = setTimeout(finish, seconds * 1000)
      this.wake = finish
    })
  }

  private async runJob(job: Job): Promise<'done' | 'failed' | 'skipped'> {
    const found = this.deps.projects.findClip(job.projectId, job)
    if (!found || found.clip.orphan) {
      this.restore(job)
      return 'skipped'
    }
    let settle = (): void => {}
    const active: Active = { job, cancelled: false, abort: new AbortController(), process: null, settled: new Promise((resolve) => (settle = resolve)) }
    this.active = active
    this.publish()
    const tempDir = join(found.project.folder, TEMP_DIR, randomUUID())
    try {
      const finished = await this.process(active, tempDir)
      this.deps.projects.patchClip(job.projectId, job, { ...finished, status: 'done', error: null })
      this.info(t('Готово: {0}', finished.fileName))
      return 'done'
    } catch (error) {
      if (active.cancelled) {
        this.restore(job)
        this.info(t('Завантаження зупинено'))
        return 'skipped'
      }
      this.fail(job, error)
      return 'failed'
    } finally {
      await rm(join(found.project.folder, TEMP_DIR), { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch(() => {})
      await this.deps.projects.rescan(job.projectId).catch(() => {})
      this.active = null
      settle()
    }
  }

  private fail(job: Job, error: unknown): void {
    const code = (error as NodeJS.ErrnoException).code
    const known =
      error instanceof ClipError
        ? error
        : error instanceof ConformError
        ? new ClipError(error.message, error.fatal)
        : code === 'ENOSPC'
          ? new ClipError(t('На диску закінчилося місце'), true)
          : new ClipError((error as Error).message)
    const clip = this.deps.projects.findClip(job.projectId, job)?.clip
    // Невдале перекачування не псує попередній готовий файл.
    this.deps.projects.patchClip(job.projectId, job, { status: clip?.fileName ? 'done' : 'error', error: known.message })
    this.info(t('Помилка: {0}', known.message))
    if (!known.fatal) return
    const rest = this.jobs.filter((j) => j.projectId === job.projectId)
    this.jobs = this.jobs.filter((j) => j.projectId !== job.projectId)
    rest.forEach((j) => this.restore(j))
    this.deps.emit({ type: 'toast', kind: 'error', message: rest.length ? t('{0}. Чергу зупинено', known.message) : known.message })
  }

  private info(text: string): void {
    this.deps.log({ text: `▸ ${text}`, transient: false })
  }

  private async exec(active: Active, tool: 'yt-dlp' | 'ffmpeg' | 'ffprobe', command: string, args: string[], options: RunOptions): Promise<RunResult> {
    if (active.cancelled) throw new Cancelled()
    active.process = run(command, args, { stallMs: STALL_MS, ...options })
    try {
      const result = await active.process.result
      if (active.cancelled) throw new Cancelled()
      if (result.stalled) throw new ClipError(t('Завантаження зависло й було перервано. Спробуйте докачати кліп'))
      return result
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new ClipError(t('Не знайдено {0}. Відкрийте «Налаштування», щоб встановити його', tool), true)
      }
      throw error
    } finally {
      active.process = null
    }
  }

  private setStage(job: Job, status: 'downloading' | 'converting' | 'checking'): void {
    this.deps.projects.patchClip(job.projectId, job, { status, error: null })
    if (status !== 'checking') this.deps.emit({ type: 'progress', ...job, percent: 0 })
  }

  private logCommand(tool: string, args: string[]): void {
    this.info(`${tool} ${args.map((arg) => (/[\s;,]/.test(arg) ? `"${arg}"` : arg)).join(' ')}`)
  }

  /** Кліпи того самого відео, які чекають на ті самі налаштування: їхні відрізки качаються разом. */
  private batch(job: Job): { startSec: number; endSec: number }[] {
    const same = (other: Job): boolean => other.projectId === job.projectId && other.sourceId === job.sourceId && JSON.stringify(other.wish ?? {}) === JSON.stringify(job.wish ?? {})
    return this.jobs.filter(same).flatMap((other) => {
      const clip = this.deps.projects.findClip(other.projectId, other)?.clip
      return clip && !clip.orphan ? [seconds(clip)] : []
    })
  }

  /** Оригінал з диска або YouTube, щонайбільше один прохід ffmpeg, перевірка результату. */
  private async process(active: Active, tempDir: string): Promise<Pick<Clip, 'fileName' | 'sizeBytes' | 'media' | 'origin'>> {
    const { job } = active
    const { project, source, clip } = this.deps.projects.findClip(job.projectId, job)!
    const options: DownloadOptions = { ...project.options, ...job.wish }
    if (!source.videoId) throw new ClipError(t('Посилання на відео некоректне'))
    await this.deps.projects.ensureFolder(project.id)
    await mkdir(tempDir, { recursive: true })

    const { exec, toneMapping } = await this.tools(active)
    this.setStage(job, 'downloading')
    const chunk = await this.deps.conform.acquire(
      {
        videoId: source.videoId,
        meta: source.meta,
        wish: { quality: options.quality, fpsCap: options.fpsCap, color: options.color },
        noAudio: options.noAudio,
        canConvert: options.color !== 'hdr' && (options.precise || options.h264),
        cookies: options.cookies,
        toneMapping,
        clip: seconds(clip),
        batch: this.batch(job)
      },
      { exec, signal: active.abort.signal, onPercent: (percent) => this.deps.emit({ type: 'progress', ...job, percent }) }
    )

    const request = this.plan(chunk, clip, options, join(tempDir, 'tmp_result.mp4'))
    const videoSec = source.meta?.durationSec ?? null
    const targetMs = request.cut.durationMs
    // Без відомої тривалості відео кінець відрізка міг законно вийти за межі ролика.
    const minimumMs = videoSec === null ? 0 : Math.min(targetMs, videoSec * 1000 - clip.startMs) - 1000
    const isCopy = planProcessing(chunk.probe, options, request) === 'copy'
    this.setStage(job, 'converting')
    const result = isCopy ? await this.copy(active, request, targetMs, minimumMs) : await this.encode(active, request, toneMapping, targetMs, minimumMs)

    const { media } = result.probe
    const issues = compatibilityIssues(media)
    this.info(issues.length ? t('Перевірка: обмежена сумісність ({0})', issues.join(', ')) : t('Перевірка: сумісно з Windows, CapCut, DaVinci і TikTok'))
    const original = chunk.probe.media
    const origin: ClipOrigin = {
      tier: tierOf(original),
      fps: Math.round(original.fps),
      hdr: original.hdr !== null,
      wanted: options.quality,
      from: chunk.from,
      tone: result.tone,
      synced: chunk.sync !== 'none',
      encoder: result.encoder,
      failedEncoder: result.failedEncoder
    }
    const { size } = await stat(result.path)
    return { fileName: await this.place(job, result.path), sizeBytes: size, media, origin }
  }

  private plan({ path, probe, originSec, choice }: Chunk, clip: Clip, options: DownloadOptions, output: string): ProcessRequest {
    const wanted = choice?.stream
    // У кеші міг бути більший кадр, ніж просили: зменшуємо його локально.
    const size = wanted && shortSide(probe.media) > shortSide(wanted) ? { width: Math.floor(wanted.width / 2) * 2, height: Math.floor(wanted.height / 2) * 2 } : null
    return {
      input: path,
      output,
      probe,
      cut: { offsetMs: clip.startMs - originSec * 1000, durationMs: clip.endMs - clip.startMs },
      noAudio: options.noAudio,
      frame: options.frame,
      size: options.frame === 'original' ? size : null,
      fps: reducedFps(probe.media.fps, options.fpsCap)
    }
  }

  private async tools(active: Active): Promise<{ exec: Exec; toneMapping: boolean }> {
    const settings = this.deps.settings()
    const commands = toolCommands(settings)
    const exec: Exec = (tool, args, options = {}) => this.exec(active, tool, commands[tool], args, options)
    const toneMapping = await this.deps.capabilities.toneMapping(commands.ffmpeg, (args) => exec('ffmpeg', args, { captureStdout: true, stallMs: 20_000 }))
    return { exec, toneMapping }
  }

  private async probe(active: Active, path: string): Promise<Probe> {
    const { code, stdout } = await this.exec(active, 'ffprobe', ffprobeCommand(this.deps.settings()), buildProbeArgs(path), {
      captureStdout: true
    })
    const probe = code === 0 ? parseProbe(stdout) : null
    if (!probe) throw new ClipError(t('Файл пошкоджений або не містить відео'))
    return probe
  }

  private async runFfmpeg(active: Active, args: string[], targetMs: number): Promise<void> {
    this.logCommand('ffmpeg', args)
    const readProgress = createProgressReader((timeMs, summary) => {
      this.deps.log({ text: summary, transient: true })
      this.deps.emit({ type: 'progress', ...active.job, percent: Math.min(99, (timeMs / targetMs) * 100) })
    })
    const { code, lines } = await this.exec(active, 'ffmpeg', ffmpegCommand(this.deps.settings()), args, {
      onLine: (line) => void (readProgress(line) || this.deps.log({ text: line, transient: false }))
    })
    if (code !== 0) {
      const { message, fatal } = explainFfmpegError(lines)
      throw new ClipError(`ffmpeg: ${message}`, fatal)
    }
  }

  /** Перевіряє готовий файл тим самим ffprobe, що й вихідний. */
  private async verify(active: Active, path: string, minimumMs: number): Promise<Probe> {
    this.setStage(active.job, 'checking')
    const probe = await this.probe(active, path)
    if (probe.durationMs !== null && probe.durationMs < minimumMs) {
      throw new ClipError(t('Готовий файл закороткий: {0} с', Math.round(probe.durationMs / 1000)))
    }
    return probe
  }

  private async copy(active: Active, request: ProcessRequest, targetMs: number, minimumMs: number): Promise<Processed> {
    await this.runFfmpeg(active, buildCopyArgs(request), targetMs)
    return { path: request.output, probe: await this.verify(active, request.output, minimumMs), tone: 'none', encoder: null, failedEncoder: null }
  }

  private async encode(active: Active, request: ProcessRequest, toneMapping: boolean, targetMs: number, minimumMs: number): Promise<Processed> {
    const settings = this.deps.settings()
    const command = ffmpegCommand(settings)
    const encoder = await this.deps.capabilities.encoder(command, settings.encoder, (args) => this.exec(active, 'ffmpeg', command, args, { captureStdout: true, stallMs: 20_000 }))
    const isHdr = request.probe.media.hdr !== null
    const tone: Tone = !isHdr ? 'none' : toneMapping ? 'zscale' : 'plain'

    // Від найкращого до найнадійнішого. Наступний варіант потрібен, лише якщо попередній не спрацював.
    const attempts: { encoder: EncoderId; tone: Tone }[] = [
      { encoder, tone },
      ...(encoder === 'cpu' ? [] : [{ encoder: 'cpu' as const, tone }]),
      ...(tone === 'zscale' ? [{ encoder: 'cpu' as const, tone: 'plain' as const }] : [])
    ]
    for (const [index, attempt] of attempts.entries()) {
      try {
        const color = { none: '', zscale: t(', HDR у SDR через tone mapping'), plain: t(', HDR у 8 біт без tone mapping') }[attempt.tone]
        this.info(t('Кодування: {0}{1}', ENCODER_LABELS[attempt.encoder], color))
        if (index > 0) this.setStage(active.job, 'converting')
        await this.runFfmpeg(active, buildEncodeArgs(request, attempt.encoder, attempt.tone), targetMs)
        const probe = await this.verify(active, request.output, minimumMs)
        const issues = compatibilityIssues(probe.media)
        if (issues.length) throw new ClipError(t('Файл не пройшов перевірку: {0}', issues.join(', ')))
        return { path: request.output, probe, tone: attempt.tone, encoder: attempt.encoder, failedEncoder: attempt.encoder === encoder ? null : encoder }
      } catch (error) {
        const canRetry = error instanceof ClipError && !error.fatal && index < attempts.length - 1
        if (!canRetry) throw error
        this.info(t('{0} не впорався ({1}). Пробуємо інакше', ENCODER_LABELS[attempt.encoder], error.message))
      }
    }
    throw new ClipError(t('Не вдалося перекодувати кліп'))
  }

  /** «BMW M3 G80/» або порожній рядок, якщо опцію вимкнено чи машина невідома. */
  private async carFolder(job: Job): Promise<string> {
    const { project, source, clip } = this.deps.projects.findClip(job.projectId, job)!
    if (!project.options.carFolders) return ''
    const name = safeName((await this.deps.carFolder(source.videoId!, clip).catch(() => null)) ?? '', 60)
    // Якщо підпапку створити не вдалося, кліп просто ляже поруч з іншими.
    return name && (await mkdir(clipPath(project, name), { recursive: true }).then(() => true, () => false)) ? `${name}/` : ''
  }

  /** Переносить готовий файл у папку проєкту, ніколи не затираючи чужий. */
  private async place(job: Job, from: string): Promise<string> {
    const folder = await this.carFolder(job)
    const { project, clip } = this.deps.projects.findClip(job.projectId, job)!
    const previous = clip.fileName
    if (previous) {
      await rm(clipPath(project, previous), { force: true }).catch(() => {})
      if (!previous.startsWith(folder) || !folder) await removeEmptyParent(project, previous)
    }
    const base = folder + clipBaseName(clip)
    const owned = new Set(project.sources.flatMap((s) => s.clips.filter((c) => c !== clip && c.fileName).map((c) => c.fileName!.toLowerCase())))
    const name = uniqueName(base, '.mp4', (n) => owned.has(n.toLowerCase()) || existsSync(clipPath(project, n)))
    await renameWithRetry(from, clipPath(project, name))
    return name
  }
}
