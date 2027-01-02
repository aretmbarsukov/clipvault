import { t } from '@shared/i18n'
import type { CookiesBrowser, LogLine, Settings, VideoMeta } from '@shared/types'
import { watchUrl } from '@shared/youtube'
import { AppError } from './errors'
import { parseFormats, type MediaFormat } from './services/formats'
import { Job, JobCancelled } from './services/job'
import { buildMetaArgs, explainError, parseMeta } from './services/ytdlp'
import { ytDlpCommand } from './tools'

export interface Video {
  meta: VideoMeta
  formats: MediaFormat[]
  /** yt-dlp попередив, що не знайшов Deno: без нього YouTube віддає не всі формати. */
  noRuntime: boolean
  fetchedAt: number
}

interface Pending {
  job: Job
  result: Promise<Video>
  /** Скільки запитів чекають на цей процес. Коли не лишиться жодного, він завершується. */
  waiting: number
}

interface Deps {
  settings: () => Settings
  log: (line: LogLine) => void
}

const KEEP = 20
/** Адреса, що от-от протухне, для перегляду вже не годиться. */
const EXPIRY_MARGIN_MS = 2 * 60_000

/** Один виклик yt-dlp дає і дані про відео, і адреси потоків для плеєра. */
export class Videos {
  private readonly cache = new Map<string, Video>()
  private readonly pending = new Map<string, Pending>()

  constructor(private readonly deps: Deps) {}

  /** newerThan: час, після якого дані мають бути отримані. 0 підходить будь-яким, що ще діють. */
  async get(videoId: string, cookies: CookiesBrowser, { signal, newerThan }: { signal: AbortSignal; newerThan: number }): Promise<Video> {
    if (signal.aborted) throw new JobCancelled()
    const cached = this.cache.get(videoId)
    if (cached && cached.fetchedAt > newerThan && !isExpired(cached)) return cached

    const key = `${videoId} ${cookies}`
    let entry = this.pending.get(key)
    if (!entry) {
      const job = new Job()
      const started: Pending = { job, waiting: 0, result: this.fetch(videoId, cookies, job) }
      started.result.catch(() => {}).finally(() => this.pending.get(key) === started && this.pending.delete(key))
      this.pending.set(key, started)
      entry = started
    }
    return this.join(key, entry, signal)
  }

  private join(key: string, entry: Pending, signal: AbortSignal): Promise<Video> {
    entry.waiting++
    return new Promise((resolve, reject) => {
      const leave = (): void => {
        reject(new JobCancelled())
        if (--entry.waiting) return
        if (this.pending.get(key) === entry) this.pending.delete(key)
        void entry.job.cancel()
      }
      signal.addEventListener('abort', leave, { once: true })
      entry.result.then(resolve, reject).finally(() => signal.removeEventListener('abort', leave))
    })
  }

  private async fetch(videoId: string, cookies: CookiesBrowser, job: Job): Promise<Video> {
    const settings = this.deps.settings()
    const result = await job
      .exec(ytDlpCommand(settings), buildMetaArgs(watchUrl(videoId), cookies, settings.ffmpegPath), {
        captureStdout: true,
        stallMs: 90_000,
        onLine: (text) => this.deps.log({ text, transient: false })
      })
      .catch((error: Error) => {
        if ((error.cause as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error
        throw new AppError(t('Не знайдено yt-dlp. Відкрийте «Налаштування», щоб встановити його'), 'ytdlp')
      })
    if (result.stalled) throw new AppError(t('YouTube не відповідає. Спробуйте ще раз'), 'network')
    const noRuntime = result.lines.some((line) => /no supported javascript runtime/i.test(line))
    if (result.code !== 0) {
      const { message, code } = explainError(result.lines)
      if (noRuntime && (!code || code === 'deno')) throw new AppError(t('Без Deno yt-dlp не може отримати відео. Встановіть його командою нижче'), 'deno')
      throw new AppError(message, code)
    }
    const meta = parseMeta(result.stdout)
    const video = { meta, formats: parseFormats((JSON.parse(result.stdout) as { formats?: unknown }).formats), noRuntime, fetchedAt: Date.now() }
    this.cache.delete(videoId)
    this.cache.set(videoId, video)
    if (this.cache.size > KEEP) this.cache.delete(this.cache.keys().next().value!)
    return video
  }

  async cancelAll(): Promise<void> {
    await Promise.all([...this.pending.values()].map((p) => p.job.cancel()))
  }
}

const isExpired = ({ formats }: Video): boolean =>
  formats.some((f) => f.expiresAt !== null && f.expiresAt - EXPIRY_MARGIN_MS < Date.now())
