/** Частина HTMLMediaElement, яка потрібна для синхронізації. Так контролер можна перевірити без браузера. */
export interface MediaLike {
  currentTime: number
  playbackRate: number
  volume: number
  muted: boolean
  readonly duration: number
  readonly paused: boolean
  readonly ended: boolean
  readonly seeking: boolean
  readonly readyState: number
  play(): Promise<void>
  pause(): void
}

/** Є що показувати далі, а не лише поточний кадр (HAVE_FUTURE_DATA). */
const READY = 3
const MAX_DRIFT_SEC = 0.15
/** На більшій швидкості мова нерозбірлива, а Chromium може заїкатися. */
export const MAX_AUDIBLE_RATE = 2

/**
 * Веде відео та окрему звукову доріжку як одне ціле. Головне завжди відео.
 * Якщо звук уже у відеофайлі, працює лише з ним.
 */
export class SyncController {
  /** Чого хоче користувач. Елементи можуть тимчасово стояти, поки щось довантажується. */
  playing = false
  /** Відтворення ввімкнене, але чекає на дані. */
  waiting = false
  private attached = false
  private separate = false
  private rate = 1
  private volume = 1
  private muted = false

  constructor(
    private readonly video: MediaLike,
    private readonly audio: MediaLike
  ) {}

  /** Викликати після зміни src. */
  attach(separateAudio: boolean): void {
    this.attached = true
    this.separate = separateAudio
    this.waiting = false
    this.applySound()
    this.applyRate()
  }

  /** Поки готується новий потік, старий не має грати, навіть якщо змінять швидкість чи гучність. */
  detach(): void {
    this.attached = false
    this.waiting = false
    this.stop(this.video)
    this.stop(this.audio)
  }

  private audioActive(): boolean {
    return this.separate && this.rate <= MAX_AUDIBLE_RATE && !this.audioOver()
  }

  /** Звук часто на частку секунди коротший за відео: на нього в самому кінці не чекаємо. */
  private audioOver(): boolean {
    return this.audio.ended || this.video.currentTime >= this.audio.duration
  }

  private isReady(element: MediaLike): boolean {
    return !element.seeking && (element.readyState >= READY || element.ended)
  }

  play(): void {
    // Після кінця play() почав би спочатку лише відео, без звуку.
    if (this.video.ended) this.seek(0)
    this.playing = true
    this.update()
  }

  pause(): void {
    this.playing = false
    this.update()
  }

  seek(time: number): void {
    this.video.currentTime = time
    if (this.separate) this.audio.currentTime = time
    this.update()
  }

  setRate(rate: number): void {
    const wasActive = this.audioActive()
    this.rate = rate
    this.applyRate()
    this.applySound()
    if (!wasActive && this.audioActive()) this.audio.currentTime = this.video.currentTime
    this.update()
  }

  setSound(volume: number, muted: boolean): void {
    this.volume = volume
    this.muted = muted
    this.applySound()
  }

  private applyRate(): void {
    for (const element of [this.video, this.audio]) {
      try {
        element.playbackRate = this.rate
      } catch {
        // Непідтримувана швидкість: елемент лишається на попередній.
      }
    }
  }

  private applySound(): void {
    const silent = this.muted || this.rate > MAX_AUDIBLE_RATE
    this.video.volume = this.audio.volume = this.volume
    this.video.muted = this.separate || silent
    this.audio.muted = silent
  }

  /** Викликати на кожну подію елементів: звіряє їхній стан із бажаним. */
  update(): void {
    if (!this.attached) return
    if (this.playing && this.video.ended) this.playing = false
    if (!this.playing) {
      this.waiting = false
      this.stop(this.video)
      this.stop(this.audio)
      return
    }
    const active = this.audioActive() ? [this.video, this.audio] : [this.video]
    if (!this.audioActive()) this.stop(this.audio)
    this.waiting = !active.every((element) => this.isReady(element))
    // Самотнє відео браузер зупиняє й продовжує сам. Пара чекає разом, щоб звук не втік від картинки.
    if (this.waiting && active.length > 1) return active.forEach((element) => this.stop(element))
    for (const element of active) if (element.paused) element.play().catch(() => {})
  }

  private stop(element: MediaLike): void {
    if (!element.paused) element.pause()
  }

  /** Раз на чверть секунди. Малу різницю не чіпає: кожна правка чутна як тріск. */
  correctDrift(): void {
    if (!this.playing || this.waiting || !this.audioActive()) return
    if ([this.video, this.audio].some((element) => element.paused || element.seeking)) return
    if (Math.abs(this.audio.currentTime - this.video.currentTime) > MAX_DRIFT_SEC) this.audio.currentTime = this.video.currentTime
  }
}
