import { t } from '@shared/i18n'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { watchUrl } from '@shared/youtube'
import type { Conform, Exec } from './conform/conform'
import { renderMontage } from './render/render'
import type { AppEvent, EncoderId, LogLine, Project, Settings, TaskState } from '@shared/types'
import { clipPath, TEMP_DIR } from './folders'
import { renameWithRetry } from './json-file'
import { safeName, uniqueName } from './naming'
import type { ClipRef, Projects } from './projects'
import type { Capabilities } from './services/capabilities'
import {
  buildConcatArgs,
  buildFrameArgs,
  buildNormalizeArgs,
  buildProbeArgs,
  buildSignatureArgs,
  concatList,
  createProgressReader,
  parseProbe,
  type Probe
} from './services/ffmpeg'
import { Job, JobCancelled } from './services/job'
import { buildAudioArgs, explainError, explainFfmpegError, isProgressLine, parseProgress } from './services/ytdlp'
import { ffmpegCommand, ffprobeCommand, toolCommands, ytDlpCommand } from './tools'

interface Deps {
  projects: Projects
  capabilities: Capabilities
  conform: Conform
  settings: () => Settings
  emit: (event: AppEvent) => void
  log: (line: LogLine) => void
}

/** Дії поза чергою завантажень: склейка, звук, кадр. Результат лишається у папці проєкту. */
export class Tasks {
  private active: { state: TaskState; job: Job; done: Promise<unknown> } | null = null

  constructor(private readonly deps: Deps) {}

  state(): TaskState | null {
    return this.active?.state ?? null
  }

  isBusy(projectId: string): boolean {
    return this.active?.state.projectId === projectId
  }

  async cancel(projectId?: string): Promise<void> {
    const active = this.active
    if (!active || (projectId !== undefined && active.state.projectId !== projectId)) return
    await active.job.cancel()
    await active.done.catch(() => {})
  }

  private progress(percent: number, step?: string): void {
    if (!this.active) return
    this.active.state = { ...this.active.state, percent: Math.min(99, percent), ...(step ? { step } : {}) }
    this.deps.emit({ type: 'task', task: this.active.state })
  }

  /** Запускає одну дію, дає їй тимчасову папку й завжди прибирає за нею. */
  private async start(projectId: string, label: string, work: (job: Job, temp: string) => Promise<string>): Promise<void> {
    if (this.active) throw new Error(t('Спершу завершиться «{0}»', this.active.state.label))
    const project = this.deps.projects.get(projectId)
    const job = new Job()
    // Власна папка, бо черга прибирає свою після кожного кліпу.
    const temp = join(project.folder, `${TEMP_DIR}-${randomUUID().slice(0, 8)}`)
    const execute = async (): Promise<string> => {
      try {
        await this.deps.projects.ensureFolder(projectId)
        await mkdir(temp, { recursive: true })
        return await work(job, temp)
      } finally {
        await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch(() => {})
      }
    }
    this.active = { state: { projectId, label, percent: null }, job, done: Promise.resolve() }
    this.deps.emit({ type: 'task', task: this.active.state })
    const done = execute()
    this.active.done = done
    try {
      const name = await done
      this.deps.emit({ type: 'toast', kind: 'success', message: t('Збережено: {0}', name) })
    } catch (error) {
      if (!(error instanceof JobCancelled)) throw error
    } finally {
      this.active = null
      this.deps.emit({ type: 'task', task: null })
      await this.deps.projects.rescan(projectId).catch(() => {})
    }
  }

  private async save(project: Project, from: string, base: string, extension: string): Promise<string> {
    const name = uniqueName(base, extension, (n) => existsSync(clipPath(project, n)))
    await renameWithRetry(from, clipPath(project, name))
    return name
  }

  private async ffmpeg(job: Job, args: string[], onPercent: ((percent: number) => void) | null, totalMs = 1): Promise<void> {
    const read = createProgressReader((timeMs, summary) => {
      this.deps.log({ text: summary, transient: true })
      onPercent?.(Math.min(1, timeMs / totalMs) * 100)
    })
    const { code, lines } = await job.exec(ffmpegCommand(this.deps.settings()), args, {
      onLine: (line) => void (read(line) || this.deps.log({ text: line, transient: false }))
    })
    if (code !== 0) throw new Error(explainFfmpegError(lines).message)
  }

  async downloadAudio(projectId: string, sourceId: string): Promise<void> {
    const project = this.deps.projects.get(projectId)
    const source = project.sources.find((s) => s.id === sourceId)
    if (!source?.videoId) throw new Error(t('Вставте посилання на відео YouTube'))
    const { videoId, meta } = source
    await this.start(projectId, t('Завантаження звуку'), async (job, temp) => {
      const settings = this.deps.settings()
      const args = buildAudioArgs(watchUrl(videoId), project.options.cookies, settings.ffmpegPath)
      const { code, lines } = await job.exec(ytDlpCommand(settings), args, {
        cwd: temp,
        onLine: (line) => {
          this.deps.log({ text: line, transient: isProgressLine(line) })
          const percent = parseProgress(line, 1)
          if (percent !== null) this.progress(percent)
        }
      })
      if (code !== 0) throw new Error(explainError(lines).message)
      return this.save(project, join(temp, 'audio.mp3'), safeName(meta?.title ?? '', 100, videoId), '.mp3')
    })
  }

  async mergeClips(projectId: string): Promise<void> {
    const project = this.deps.projects.get(projectId)
    const clips = project.sources.flatMap((s) => s.clips.filter((c) => c.fileName && !c.orphan))
    if (clips.length < 2) throw new Error(t('Для склейки потрібно хоча б два готові кліпи'))
    if (clips.some((c) => c.media?.hdr)) throw new Error(t('Кліпи в HDR не склеюються. Перекачайте їх з кольором «Сумісний SDR»'))
    const paths = clips.map((c) => clipPath(project, c.fileName!))

    await this.start(projectId, t('Склейка кліпів'), async (job, temp) => {
      const settings = this.deps.settings()
      const probes: Probe[] = []
      const signatures = new Set<string>()
      for (const path of paths) {
        const { code, stdout } = await job.exec(ffprobeCommand(settings), buildProbeArgs(path), { captureStdout: true })
        const probe = code === 0 ? parseProbe(stdout) : null
        if (!probe) throw new Error(t('Не вдалося прочитати {0}', basename(path)))
        probes.push(probe)
        signatures.add((await job.exec(ffprobeCommand(settings), buildSignatureArgs(path), { captureStdout: true })).stdout)
      }
      const totalMs = probes.reduce((sum, p) => sum + (p.durationMs ?? 0), 0)

      let parts = paths
      // Однаково закодовані кліпи склеюються миттєво й без втрат, інакше приводимо всі до першого.
      if (signatures.size > 1 || probes.some((p) => p.media.codec !== 'h264')) {
        const command = ffmpegCommand(settings)
        const encoder = await this.deps.capabilities.encoder(command, settings.encoder, (args) =>
          job.exec(command, args, { captureStdout: true, stallMs: 20_000 })
        )
        const first = probes[0]!.media
        const target = {
          width: first.width,
          height: first.height,
          fps: Math.max(...probes.map((p) => p.media.fps)) || 30,
          withAudio: probes.every((p) => p.media.audioCodec !== null)
        }
        // Частини мають бути закодовані однаково, тому після відмови GPU починаємо всі спочатку на CPU.
        const normalize = async (encoder: EncoderId): Promise<string[]> => {
          const outputs: string[] = []
          let passedMs = 0
          for (const [index, path] of paths.entries()) {
            const output = join(temp, `${encoder}${index}.mp4`)
            const durationMs = probes[index]!.durationMs ?? 1
            const before = passedMs
            await this.ffmpeg(
              job,
              buildNormalizeArgs(path, output, target, encoder),
              (percent) => this.progress(((before + (percent / 100) * durationMs) / totalMs) * 100),
              durationMs
            )
            passedMs += durationMs
            outputs.push(output)
          }
          return outputs
        }
        parts = await normalize(encoder).catch((error: unknown) => {
          if (error instanceof JobCancelled || encoder === 'cpu') throw error
          return normalize('cpu')
        })
      }
      const list = join(temp, 'list.txt')
      await writeFile(list, concatList(parts), 'utf8')
      const output = join(temp, 'merged.mp4')
      await this.ffmpeg(job, buildConcatArgs(list, output), null)
      return this.save(project, output, t('{0} - разом', safeName(project.name, 80, t('Проєкт'))), '.mp4')
    })
  }

  /** Фінальний ролик із монтажного листа. Оригінали беруться з диска, якщо вони там є. */
  async renderMontage(projectId: string): Promise<void> {
    const project = this.deps.projects.get(projectId)
    await this.start(projectId, t('Рендер ролика'), async (job, temp) => {
      const commands = toolCommands(this.deps.settings())
      const exec: Exec = (tool, args, options = {}) => job.exec(commands[tool], args, options)
      const { path, result } = await renderMontage(this.deps, project, { exec, signal: job.signal, temp, onProgress: (share, step) => this.progress(share * 100, step) })
      const { media } = result
      const base = `${safeName(project.name, 80, t('Проєкт'))} ${Math.min(media.width, media.height)}p${Math.round(media.fps)}`
      const fileName = await this.save(project, path, base, '.mp4')
      this.deps.projects.addRender(projectId, { ...result, id: randomUUID(), createdAt: new Date().toISOString(), fileName })
      return fileName
    })
  }

  /** Кадр береться з готового кліпу, тому має повну роздільну здатність. */
  async saveFrame(projectId: string, ref: ClipRef, timeMs: number): Promise<string> {
    const found = this.deps.projects.findClip(projectId, ref)
    if (!found?.clip.fileName) throw new Error(t('Файл не знайдено'))
    const { project, clip } = found
    const input = clipPath(project, clip.fileName!)
    const base = t('{0} кадр {1}с', clip.fileName!.replace(/\.mp4$/, ''), (Math.max(0, timeMs) / 1000).toFixed(1).replace('.', ','))
    const name = uniqueName(base, '.png', (n) => existsSync(clipPath(project, n)))
    await this.ffmpeg(new Job(), buildFrameArgs(input, clipPath(project, name), Math.max(0, timeMs)), null)
    if (!existsSync(clipPath(project, name))) throw new Error(t('У цьому місці немає кадру'))
    await this.deps.projects.rescan(projectId)
    return name
  }
}
