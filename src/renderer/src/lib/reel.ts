import { neighbour, playWindow, type CutItem } from '@shared/cut'

/** Те, що потрібно від <video>. У тестах замість нього підставний об'єкт. */
export interface Deck {
  currentTime: number
  readonly ended: boolean
  readonly paused: boolean
  play(): Promise<void>
  pause(): void
}

export interface ReelState {
  id: string | null
  /** Який із двох плеєрів зараз видно. */
  deck: 0 | 1
  playing: boolean
  /** Програє всю нарізку підряд, а не один кліп. */
  auto: boolean
}

export const CONTEXT_MS = 3000

/**
 * Грає нарізку з локального файлу без пауз між кліпами: поки один <video> грає,
 * другий уже стоїть на початку наступного кліпу.
 */
export class Reel {
  private items: CutItem[] = []
  private durationMs = 0
  private contextMs = 0
  private deck: 0 | 1 = 0
  private id: string | null = null
  private playing = false
  private auto = false
  /** Кліп, на початку якого стоїть прихований плеєр. */
  private ready: { id: string; startMs: number } | null = null

  constructor(
    private readonly decks: readonly [Deck, Deck],
    private readonly onChange: (state: ReelState) => void
  ) {}

  private get front(): Deck {
    return this.decks[this.deck]
  }

  private get back(): Deck {
    return this.decks[this.deck === 0 ? 1 : 0]
  }

  get timeMs(): number {
    return this.front.currentTime * 1000
  }

  get current(): CutItem | null {
    return this.items.find((item) => item.id === this.id) ?? null
  }

  state(): ReelState {
    return { id: this.id, deck: this.deck, playing: this.playing, auto: this.auto }
  }

  private publish(): void {
    this.onChange(this.state())
  }

  private windowOf(item: CutItem): { startMs: number; endMs: number } {
    return playWindow(item, this.contextMs, this.durationMs)
  }

  /** Новий склад, порядок або межі. Поточний кліп грає далі, вже з новими межами. */
  setItems(items: CutItem[], durationMs: number): void {
    this.items = items
    this.durationMs = durationMs
    if (this.id !== null && !this.current) {
      this.pause()
      this.id = null
      this.publish()
    }
    this.prepare()
  }

  /** Запас із обох боків, щоб побачити, чи не обрізано заїзд. */
  setContext(contextMs: number): void {
    if (contextMs === this.contextMs) return
    this.contextMs = contextMs
    const item = this.current
    if (item) this.open(item, this.playing)
  }

  private prepare(): void {
    const next = this.auto ? neighbour(this.items, this.id, 1) : null
    if (!next) return void (this.ready = null)
    const { startMs } = this.windowOf(next)
    if (this.ready?.id === next.id && this.ready.startMs === startMs) return
    this.back.pause()
    this.back.currentTime = startMs / 1000
    this.ready = { id: next.id, startMs }
  }

  private open(item: CutItem, play: boolean): void {
    const { startMs } = this.windowOf(item)
    this.front.pause()
    if (this.ready?.id === item.id && this.ready.startMs === startMs) this.deck = this.deck === 0 ? 1 : 0
    else this.front.currentTime = startMs / 1000
    this.ready = null
    this.id = item.id
    this.playing = play
    if (play) this.start()
    this.prepare()
    this.publish()
  }

  private start(): void {
    const deck = this.front
    // Швидке перемикання перериває play(): це не помилка.
    void deck.play().catch(() => {
      if (deck !== this.front || !deck.paused || !this.playing) return
      this.playing = false
      this.publish()
    })
  }

  /** Відкриває один кліп. Режим «підряд» лишається, якщо він уже ввімкнений. */
  select(id: string, play = true): void {
    const item = this.items.find((i) => i.id === id)
    if (item) this.open(item, play)
  }

  /** Вся нарізка від початку. */
  playAll(): void {
    const first = neighbour(this.items, null, 1)
    if (!first) return
    this.auto = true
    this.open(first, true)
  }

  stopAuto(): void {
    this.auto = false
    this.ready = null
    this.publish()
  }

  /** Сусідній залишений кліп. Повертає false, якщо далі нічого немає. */
  step(direction: 1 | -1): boolean {
    const next = neighbour(this.items, this.id, direction)
    if (!next) return false
    this.open(next, this.playing || this.auto)
    return true
  }

  pause(): void {
    this.front.pause()
    if (!this.playing) return
    this.playing = false
    this.publish()
  }

  toggle(): void {
    if (this.playing) return this.pause()
    const item = this.current ?? neighbour(this.items, null, 1)
    if (!item) return
    const { startMs, endMs } = this.windowOf(item)
    if (item.id !== this.id || this.timeMs >= endMs - 50 || this.timeMs < startMs - 50) return this.open(item, true)
    this.playing = true
    this.start()
    this.publish()
  }

  seek(ms: number): void {
    this.front.currentTime = Math.max(0, ms) / 1000
  }

  /** Викликається щокадру: кінець кліпу треба зловити точніше, ніж дає timeupdate. */
  tick(): void {
    const item = this.current
    if (!this.playing || !item || (this.timeMs < this.windowOf(item).endMs && !this.front.ended)) return
    const next = this.auto ? neighbour(this.items, this.id, 1) : null
    if (next) return this.open(next, true)
    this.auto = false
    this.pause()
    this.publish()
  }
}
