import { t } from '@shared/i18n'
import type { ErrorCode, PreviewQuality, StreamFailure, StreamInfo } from '@shared/types'
import { ApiError } from './api'
import { SyncController, type MediaLike } from './sync'

export interface PlayerMedia extends MediaLike {
  src: string
  readonly error: { readonly code: number } | null
  load(): void
  removeAttribute(name: string): void
  addEventListener(type: string, listener: () => void): void
  removeEventListener(type: string, listener: () => void): void
}

export interface PlayerBackend {
  resolve(request: { quality: PreviewQuality; exclude: string[]; refresh: boolean }): Promise<StreamInfo>
  failure(): Promise<StreamFailure | null>
  release(): void
}

export interface PlayerState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  stream: StreamInfo | null
  error: { message: string; code: ErrorCode | undefined } | null
  /** Коротке пояснення, чому картинка змінилася. */
  note: string | null
  playing: boolean
  waiting: boolean
  duration: number
}

const MAX_REFRESHES = 2
/** Стільки чекаємо на дані, перш ніж вважати потік завислим. */
const STALL_TICKS = 80
/** Після 10 секунд нормального відтворення збої рахуються заново. */
const HEALTHY_TICKS = 40
const TICK_MS = 250
const MEDIA_ERR_ABORTED = 1
const MEDIA_ERR_NETWORK = 2
const EVENTS = ['canplay', 'canplaythrough', 'loadedmetadata', 'waiting', 'stalled', 'playing', 'seeking', 'seeked', 'ended', 'pause', 'timeupdate']

const INITIAL: PlayerState = { status: 'idle', stream: null, error: null, note: null, playing: false, waiting: false, duration: 0 }

/** Плеєр без інтерфейсу: потоки, синхронізація, оновлення протухлих адрес і запасні формати. */
export class Player {
  readonly sync: SyncController
  state = INITIAL
  private quality: PreviewQuality
  private exclude: string[] = []
  private refreshes = 0
  /** Зростає з кожним новим потоком: події та відповіді старого ігноруються. */
  private generation = 0
  private recovering = false
  private disposed = false
  /** Після помилки елемент забуває позицію, тому пам'ятаємо її самі. */
  private position: number
  private pendingSeek: number | null = null
  private seekTimer: ReturnType<typeof setTimeout> | null = null
  private stopAt: number | null = null
  private loop: { start: number; end: number } | null = null
  private stalledTicks = 0
  private healthyTicks = 0
  private readonly timer: ReturnType<typeof setInterval>
  private readonly cleanups: (() => void)[] = []

  constructor(
    private readonly video: PlayerMedia,
    private readonly audio: PlayerMedia,
    private readonly backend: PlayerBackend,
    options: { quality: PreviewQuality; position: number },
    private readonly onChange: (state: PlayerState) => void
  ) {
    this.sync = new SyncController(video, audio)
    this.quality = options.quality
    this.position = options.position
    for (const element of [video, audio]) {
      const onEvent = (): void => this.onMedia()
      const onError = (): void => this.onError(element)
      for (const type of EVENTS) element.addEventListener(type, onEvent)
      element.addEventListener('error', onError)
      this.cleanups.push(() => {
        for (const type of EVENTS) element.removeEventListener(type, onEvent)
        element.removeEventListener('error', onError)
      })
    }
    this.timer = setInterval(() => this.tick(), TICK_MS)
  }

  private set(patch: Partial<PlayerState>): void {
    if (this.disposed) return
    const next = { ...this.state, ...patch }
    if ((Object.keys(next) as (keyof PlayerState)[]).every((key) => next[key] === this.state[key])) return
    this.state = next
    this.onChange(next)
  }

  /** Поточна позиція; під час завантаження це те місце, яке відкриється. */
  get time(): number {
    return this.pendingSeek ?? this.position
  }

  open(autoplay: boolean): Promise<void> {
    this.sync.playing = autoplay
    return this.load({ refresh: false })
  }

  /** Кнопка «Оновити потік»: усе спочатку, з новими адресами. */
  retry(): Promise<void> {
    this.exclude = []
    this.refreshes = 0
    this.sync.playing = true
    return this.load({ refresh: true })
  }

  setQuality(quality: PreviewQuality): void {
    if (quality === this.quality) return
    this.quality = quality
    this.exclude = []
    this.set({ note: null })
    if (this.state.status !== 'idle') void this.load({ refresh: false })
  }

  /** Відтворює готовий локальний файл, якщо прямого потоку немає. */
  openFile(url: string, durationSec: number | null): void {
    this.generation++
    this.backend.release()
    this.attach({ videoUrl: url, audioUrl: null, videoFormat: 'file', audioFormat: null, height: 0, fps: 0, hasSound: true, durationSec })
  }

  private async load({ refresh, note }: { refresh: boolean; note?: string }): Promise<void> {
    const generation = ++this.generation
    this.sync.detach()
    this.set({ status: 'loading', error: null, ...(note ? { note } : {}) })
    try {
      const stream = await this.backend.resolve({ quality: this.quality, exclude: this.exclude, refresh })
      if (generation === this.generation && !this.disposed) this.attach(stream)
    } catch (error) {
      if (generation !== this.generation) return
      this.sync.playing = false
      this.set({
        status: 'error',
        playing: false,
        waiting: false,
        error: { message: error instanceof Error ? error.message : String(error), code: error instanceof ApiError ? error.code : undefined }
      })
    }
  }

  private attach(stream: StreamInfo): void {
    this.recovering = false
    this.stalledTicks = 0
    this.healthyTicks = 0
    this.video.src = stream.videoUrl
    if (stream.audioUrl) this.audio.src = stream.audioUrl
    else this.clear(this.audio)
    this.sync.attach(stream.audioUrl !== null)
    this.set({ status: 'ready', stream, error: null, duration: stream.durationSec ?? 0 })
    this.sync.seek(this.position)
    this.publish()
  }

  private clear(element: PlayerMedia): void {
    element.pause()
    if (!element.src) return
    element.removeAttribute('src')
    element.load()
  }

  toggle(): void {
    if (this.sync.playing) this.pause()
    else this.play()
  }

  play(): void {
    if (this.state.status === 'idle') return void this.open(true)
    this.sync.playing = true
    if (this.state.status === 'ready') this.sync.play()
    this.publish()
  }

  pause(): void {
    this.sync.pause()
    this.publish()
  }

  /** Ручна перемотка скасовує зупинку в кінці відрізка. */
  seek(time: number): void {
    this.stopAt = null
    this.moveTo(time)
  }

  /** Під час перетягування повзунка в YouTube йде лише остання позиція, а не кожна проміжна. */
  private moveTo(time: number): void {
    const target = Math.max(0, Math.min(time, this.state.duration || Infinity))
    this.position = target
    if (this.state.status !== 'ready') return this.publish()
    if (!this.video.seeking) return this.applySeek(target)
    this.pendingSeek = target
    this.seekTimer ??= setTimeout(() => this.applySeek(this.pendingSeek ?? this.position), TICK_MS)
  }

  private applySeek(time: number): void {
    if (this.seekTimer) clearTimeout(this.seekTimer)
    this.seekTimer = null
    this.pendingSeek = null
    this.position = time
    this.sync.seek(time)
    this.publish()
  }

  /** Програє відрізок і зупиняється точно в його кінці. */
  playRange(start: number, end: number): void {
    this.moveTo(start)
    this.stopAt = end
    this.play()
  }

  setLoop(range: { start: number; end: number } | null): void {
    this.loop = range
  }

  private onMedia(): void {
    if (this.state.status !== 'ready') return
    if (this.pendingSeek !== null && !this.video.seeking) return this.applySeek(this.pendingSeek)
    if (this.video.readyState > 0 && !this.video.seeking) this.position = this.video.currentTime
    if (!this.state.duration && Number.isFinite(this.video.duration)) this.set({ duration: this.video.duration })
    this.sync.update()
    this.publish()
  }

  /** Інтерфейс викликає це на кожному кадрі, щоб зупинка була точною. */
  frame(): number {
    if (this.state.status === 'ready' && this.pendingSeek === null && this.video.readyState > 0 && !this.video.seeking) {
      this.position = this.video.currentTime
      const { stopAt, loop } = this
      if (this.sync.playing && stopAt !== null && this.position >= stopAt) {
        this.stopAt = null
        this.pause()
        this.moveTo(stopAt)
      } else if (this.sync.playing && loop && this.position >= loop.end) this.moveTo(loop.start)
    }
    return this.time
  }

  private tick(): void {
    if (this.state.status !== 'ready' || this.recovering) return
    this.frame()
    this.sync.update()
    this.sync.correctDrift()
    this.publish()
    if (!this.sync.playing) return
    this.stalledTicks = this.sync.waiting ? this.stalledTicks + 1 : 0
    this.healthyTicks = this.sync.waiting ? 0 : this.healthyTicks + 1
    if (this.healthyTicks === HEALTHY_TICKS) this.refreshes = 0
    if (this.stalledTicks >= STALL_TICKS) void this.recover(this.video, 'network')
  }

  private onError(element: PlayerMedia): void {
    const code = element.error?.code
    if (!code || code === MEDIA_ERR_ABORTED || this.state.status !== 'ready') return
    void this.recover(element, code === MEDIA_ERR_NETWORK ? 'network' : null)
  }

  /** Відео і звук ламаються разом, але відновлення одне на двох. */
  private async recover(element: PlayerMedia, known: StreamFailure | null): Promise<void> {
    if (this.recovering || this.disposed) return
    const { stream } = this.state
    if (!stream) return
    this.recovering = true
    const generation = this.generation
    const failure = (await this.backend.failure().catch(() => null)) ?? known
    if (generation !== this.generation || this.disposed) return
    this.recovering = false

    if (failure && this.refreshes < MAX_REFRESHES) {
      this.refreshes++
      return this.load({ refresh: true })
    }
    const broken = element === this.audio ? stream.audioFormat : stream.videoFormat
    if (stream.videoFormat === 'file' || !broken) {
      this.sync.playing = false
      return this.set({ status: 'error', playing: false, error: { message: t('Не вдалося відтворити відео'), code: 'network' } })
    }
    this.exclude = [...this.exclude, broken]
    await this.load({ refresh: false })
    if (this.disposed || this.generation !== generation + 1) return
    const next = this.state.stream
    if (this.state.status === 'ready' && next) {
      this.set({ note: t('Формат {0}p не відтворився, показуємо інший: {1}p', stream.height, next.height) })
    } else if (this.state.error?.code === 'format' && failure) {
      // Формати закінчилися не через кодеки, а через відмови сервера.
      this.set({ error: { message: t('YouTube не віддає потік. Спробуйте оновити його'), code: 'network' } })
    }
  }

  private publish(): void {
    this.set({ playing: this.sync.playing, waiting: this.sync.waiting })
  }

  dispose(): void {
    this.disposed = true
    this.generation++
    clearInterval(this.timer)
    if (this.seekTimer) clearTimeout(this.seekTimer)
    this.cleanups.forEach((cleanup) => cleanup())
    this.sync.playing = false
    this.clear(this.video)
    this.clear(this.audio)
    this.backend.release()
  }
}
