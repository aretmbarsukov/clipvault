import { t } from '@shared/i18n'
import { mkdir, readdir, rm, stat, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import { watchUrl } from '@shared/youtube'
import type { AppEvent, CookiesBrowser, LogLine, Settings } from '@shared/types'
import { renameWithRetry } from './json-file'
import { Job } from './services/job'
import { buildPreviewArgs, explainError, isProgressLine, parseProgress } from './services/ytdlp'
import { ytDlpCommand } from './tools'

const KEEP = 12

interface Deps {
  dir: string
  settings: () => Settings
  emit: (event: AppEvent) => void
  log: (line: LogLine) => void
}

/** Кеш легких копій відео для розмітки. Зберігає кілька останніх, старі видаляє сам. */
export class Previews {
  private active: { videoId: string; job: Job; result: Promise<void> } | null = null

  constructor(private readonly deps: Deps) {}

  path(videoId: string): string {
    if (!/^[\w-]{11}$/.test(videoId)) throw new Error(t('Некоректне відео'))
    return join(this.deps.dir, `${videoId}.mp4`)
  }

  async prepare(videoId: string, cookies: CookiesBrowser): Promise<void> {
    const path = this.path(videoId)
    if (await stat(path).catch(() => null)) return void (await utimes(path, new Date(), new Date()).catch(() => {}))
    if (this.active?.videoId === videoId) return this.active.result
    await this.cancel()
    const job = new Job()
    const active = { videoId, job, result: this.download(videoId, path, cookies, job) }
    this.active = active
    try {
      await active.result
    } finally {
      if (this.active === active) this.active = null
    }
  }

  private async download(videoId: string, path: string, cookies: CookiesBrowser, job: Job): Promise<void> {
    const temp = join(this.deps.dir, `tmp_${videoId}`)
    await mkdir(temp, { recursive: true })
    const settings = this.deps.settings()
    // Спершу качається відео, потім звук: кожен потік рахує відсотки від нуля.
    let stream = 0
    let last = 0
    try {
      const { code, lines } = await job.exec(ytDlpCommand(settings), buildPreviewArgs(watchUrl(videoId), cookies, settings.ffmpegPath), {
        cwd: temp,
        onLine: (line) => {
          this.deps.log({ text: line, transient: isProgressLine(line) })
          const percent = parseProgress(line, 1)
          if (percent === null) return
          if (percent < last - 20) stream++
          last = percent
          this.deps.emit({ type: 'preview', videoId, percent: stream === 0 ? percent * 0.85 : 85 + percent * 0.14 })
        }
      })
      if (code !== 0) throw new Error(explainError(lines).message)
      const file = (await readdir(temp)).find((name) => /^preview\.\w+$/.test(name))
      if (!file) throw new Error(t('Не вдалося підготувати відео для розмітки'))
      await renameWithRetry(join(temp, file), path)
    } finally {
      await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch(() => {})
    }
    void this.prune()
  }

  async cancel(): Promise<void> {
    const active = this.active
    if (!active) return
    await active.job.cancel()
    await active.result.catch(() => {})
  }

  /** Прибирає старі копії та залишки після аварійного завершення. */
  async prune(): Promise<void> {
    const names = await readdir(this.deps.dir).catch(() => [])
    const busy = this.active ? `tmp_${this.active.videoId}` : null
    for (const name of names) {
      if (name.startsWith('tmp_') && name !== busy) await rm(join(this.deps.dir, name), { recursive: true, force: true }).catch(() => {})
    }
    const files = await Promise.all(
      names.filter((n) => n.endsWith('.mp4')).map(async (name) => ({ name, time: (await stat(join(this.deps.dir, name)).catch(() => null))?.mtimeMs ?? 0 }))
    )
    for (const { name } of files.sort((a, b) => b.time - a.time).slice(KEEP)) await rm(join(this.deps.dir, name), { force: true }).catch(() => {})
  }
}
