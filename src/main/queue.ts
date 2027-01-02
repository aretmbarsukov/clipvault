import { t } from '@shared/i18n'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { compatibilityIssues } from '@shared/media'
import { ENCODER_LABELS, type AppEvent, type Clip, type DownloadOptions, type LogLine, type Quality, type QueueState, type Settings } from '@shared/types'
import { watchUrl } from '@shared/youtube'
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
  type ProcessRequest,
  type Probe,
  type ToneMapping
} from './services/ffmpeg'
import { buildDownloadArgs, downloadSection, explainError, explainFfmpegError, isProgressLine, parseProgress } from './services/ytdlp'
import { ffmpegCommand, ffprobeCommand, ytDlpCommand } from './tools'

/** quality діє лише для цього завантаження й не змінює налаштувань проєкту. */
export type ClipRequest = ClipRef & { quality?: Quality }

interface Job extends ClipRequest {
  projectId: string
}

interface Active {
  job: Job
  cancelled: boolean
  process: RunHandle | null
  /** Завершується, коли кліп повністю оброблено й тимчасові файли прибрано. */
  settled: Promise<void>
}

interface Deps {
  projects: Projects
  capabilities: Capabilities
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

const STALL_MS = 5 * 60_000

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
    const active: Active = { job, cancelled: false, process: null, settled: new Promise((resolve) => (settle = resolve)) }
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

  /** Завантаження копією потоків, аналіз, щонайбільше один прохід ffmpeg, перевірка результату. */
  private async process(
    active: Active,
    tempDir: string
  ): Promise<Pick<Clip, 'fileName' | 'sizeBytes' | 'media' | 'colorWarning'>> {
    const { job } = active
    const { project, source, clip } = this.deps.projects.findClip(job.projectId, job)!
    const options = { ...project.options, ...(job.quality ? { quality: job.quality } : {}) }
    if (!source.videoId) throw new ClipError(t('Посилання на відео некоректне'))
    await this.deps.projects.ensureFolder(project.id)
    await mkdir(tempDir, { recursive: true })

    const videoSec = source.meta?.durationSec ?? null
    const section = downloadSection(clip, options.precise, videoSec)
    const input = await this.download(active, tempDir, section, options)
    const probe = await this.probe(active, input)
    this.checkLength(probe.durationMs, section, videoSec)

    const trim = section.startMs !== clip.startMs || section.endMs !== clip.endMs
    const plan = planProcessing(probe, options, trim)
    let result = { path: input, probe, colorWarning: false }
    if (plan.kind !== 'rename') {
      this.setStage(job, 'converting')
      const request: ProcessRequest = {
        input,
        output: join(tempDir, 'tmp_result.mp4'),
        probe,
        cut: plan.trim ? { offsetMs: clip.startMs - section.startMs, durationMs: clip.endMs - clip.startMs } : null,
        noAudio: options.noAudio,
        frame: options.frame
      }
      const targetMs = request.cut?.durationMs ?? probe.durationMs ?? section.endMs - section.startMs
      // Без відомої тривалості відео кінець відрізка міг законно вийти за межі ролика.
      const minimumMs = videoSec === null ? 0 : Math.min(targetMs, videoSec * 1000 - clip.startMs) - 1000
      result =
        plan.kind === 'encode'
          ? await this.encode(active, request, targetMs, minimumMs)
          : await this.copy(active, request, targetMs, minimumMs)
    } else {
      this.setStage(job, 'checking')
      this.info(t('Потік уже сумісний, перекодування не потрібне'))
    }

    const { media } = result.probe
    const issues = compatibilityIssues(media)
    this.info(issues.length ? t('Перевірка: обмежена сумісність ({0})', issues.join(', ')) : t('Перевірка: сумісно з Windows, CapCut, DaVinci і TikTok'))
    const { size } = await stat(result.path)
    return { fileName: await this.place(job, result.path), sizeBytes: size, media, colorWarning: result.colorWarning }
  }

  private async download(
    active: Active,
    tempDir: string,
    section: { startMs: number; endMs: number },
    options: DownloadOptions
  ): Promise<string> {
    const { job } = active
    const settings = this.deps.settings()
    const { source, clip } = this.deps.projects.findClip(job.projectId, job)!
    this.setStage(job, 'downloading')
    const tempName = `tmp_${clip.id}`
    const args = buildDownloadArgs(watchUrl(source.videoId!), section, options, {
      ffmpegPath: settings.ffmpegPath,
      vertical: source.meta?.vertical ?? false,
      tempName
    })
    this.logCommand('yt-dlp', args)
    const { code, lines } = await this.exec(active, 'yt-dlp', ytDlpCommand(settings), args, {
      cwd: tempDir,
      onLine: (line) => {
        this.deps.log({ text: line, transient: isProgressLine(line) })
        const percent = parseProgress(line, section.endMs - section.startMs)
        if (percent !== null) this.deps.emit({ type: 'progress', ...job, percent })
      }
    })
    if (code !== 0) {
      const { message, fatal } = explainError(lines)
      throw new ClipError(message, fatal)
    }
    const file = (await readdir(tempDir)).find((name) => name.startsWith(`${tempName}.`) && !name.endsWith('.part'))
    if (!file) throw new ClipError(t('yt-dlp завершився, але файл не створено. Подробиці в лозі'))
    return join(tempDir, file)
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

  private async copy(active: Active, request: ProcessRequest, targetMs: number, minimumMs: number) {
    await this.runFfmpeg(active, buildCopyArgs(request), targetMs)
    return { path: request.output, probe: await this.verify(active, request.output, minimumMs), colorWarning: false }
  }

  private async encode(active: Active, request: ProcessRequest, targetMs: number, minimumMs: number) {
    const { capabilities } = this.deps
    const settings = this.deps.settings()
    const command = ffmpegCommand(settings)
    const runner = (args: string[]): Promise<RunResult> =>
      this.exec(active, 'ffmpeg', command, args, { captureStdout: true, stallMs: 20_000 })
    const encoder = await capabilities.encoder(command, settings.encoder, runner)
    const isHdr = request.probe.media.hdr !== null
    const toneMapping: ToneMapping = !isHdr ? 'none' : (await capabilities.toneMapping(command, runner)) ? 'zscale' : 'plain'

    // Від найкращого до найнадійнішого. Наступний варіант потрібен, лише якщо попередній не спрацював.
    const attempts: { encoder: typeof encoder; toneMapping: ToneMapping }[] = [
      { encoder, toneMapping },
      ...(encoder === 'cpu' ? [] : [{ encoder: 'cpu' as const, toneMapping }]),
      ...(toneMapping === 'zscale' ? [{ encoder: 'cpu' as const, toneMapping: 'plain' as const }] : [])
    ]
    for (const [index, attempt] of attempts.entries()) {
      try {
        const color = { none: '', zscale: t(', HDR у SDR через tone mapping'), plain: t(', HDR у 8 біт без tone mapping') }[attempt.toneMapping]
        this.info(t('Кодування: {0}{1}', ENCODER_LABELS[attempt.encoder], color))
        if (index > 0) this.setStage(active.job, 'converting')
        await this.runFfmpeg(active, buildEncodeArgs(request, attempt.encoder, attempt.toneMapping), targetMs)
        const probe = await this.verify(active, request.output, minimumMs)
        const issues = compatibilityIssues(probe.media)
        if (issues.length) throw new ClipError(t('Файл не пройшов перевірку: {0}', issues.join(', ')))
        return { path: request.output, probe, colorWarning: attempt.toneMapping === 'plain' }
      } catch (error) {
        const canRetry = error instanceof ClipError && !error.fatal && index < attempts.length - 1
        if (!canRetry) throw error
        this.info(t('{0} не впорався ({1}). Пробуємо інакше', ENCODER_LABELS[attempt.encoder], error.message))
      }
    }
    throw new ClipError(t('Не вдалося перекодувати кліп'))
  }

  /** Обрив мережі ffmpeg інколи вважає кінцем відео й завершується без помилки. */
  private checkLength(actualMs: number | null, section: { startMs: number; endMs: number }, videoSec: number | null): void {
    if (actualMs === null || videoSec === null) return
    const expected = Math.min(section.endMs, videoSec * 1000) - section.startMs
    if (actualMs < expected * 0.9 - 1000) {
      throw new ClipError(t('Завантаження обірвалося: {0} с замість {1} с. Спробуйте докачати', Math.round(actualMs / 1000), Math.round(expected / 1000)))
    }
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
