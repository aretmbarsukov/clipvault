import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamFailure, StreamInfo } from '@shared/types'
import { ApiError } from '../src/renderer/src/lib/api'
import { Player, type PlayerBackend, type PlayerMedia, type PlayerState } from '../src/renderer/src/lib/player'
import { SyncController } from '../src/renderer/src/lib/sync'

/** Медіаелемент без браузера: події та готовність даних задає тест. */
class FakeMedia implements PlayerMedia {
  src = ''
  error: { code: number } | null = null
  playbackRate = 1
  volume = 1
  muted = false
  duration = 100
  paused = true
  ended = false
  seeking = false
  readyState = 4
  seeks: number[] = []
  private time = 0
  private listeners = new Map<string, Set<() => void>>()

  get currentTime(): number {
    return this.time
  }
  set currentTime(value: number) {
    this.seeks.push(value)
    this.time = value
    this.ended = false
  }
  /** Відтворення пішло вперед саме, без перемотки. */
  advance(to: number): void {
    this.time = to
  }
  play(): Promise<void> {
    this.paused = false
    return Promise.resolve()
  }
  pause(): void {
    this.paused = true
  }
  load(): void {
    this.time = 0
  }
  removeAttribute(): void {
    this.src = ''
  }
  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener))
  }
  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener)
  }
  emit(type: string): void {
    this.listeners.get(type)?.forEach((listener) => listener())
  }
  fail(code: number): void {
    this.error = { code }
    this.emit('error')
  }
}

describe('синхронізація відео та звуку', () => {
  const setup = (separate = true): { video: FakeMedia; audio: FakeMedia; sync: SyncController } => {
    const [video, audio] = [new FakeMedia(), new FakeMedia()]
    const sync = new SyncController(video, audio)
    sync.attach(separate)
    return { video, audio, sync }
  }

  it('запускає, зупиняє та перемотує разом', () => {
    const { video, audio, sync } = setup()
    sync.play()
    expect([video.paused, audio.paused]).toEqual([false, false])
    sync.seek(42)
    expect([video.currentTime, audio.currentTime]).toEqual([42, 42])
    sync.pause()
    expect([video.paused, audio.paused]).toEqual([true, true])
  })

  it('звук чекає на відео, а відео на звук', () => {
    for (const slow of ['video', 'audio'] as const) {
      const media = setup()
      media.sync.play()
      media[slow].readyState = 2
      media.sync.update()
      expect([media.video.paused, media.audio.paused, media.sync.waiting]).toEqual([true, true, true])
      media[slow].readyState = 4
      media.sync.update()
      expect([media.video.paused, media.audio.paused, media.sync.waiting]).toEqual([false, false, false])
    }
  })

  it('після паузи під час буферизації сам не вмикається', () => {
    const { video, audio, sync } = setup()
    sync.play()
    audio.readyState = 1
    sync.update()
    sync.pause()
    audio.readyState = 4
    sync.update()
    expect([video.paused, audio.paused]).toEqual([true, true])
  })

  it('виправляє лише помітну різницю', () => {
    const { video, audio, sync } = setup()
    sync.play()
    video.advance(10)
    audio.advance(10.1)
    sync.correctDrift()
    expect(audio.seeks).toEqual([])
    audio.advance(10.3)
    sync.correctDrift()
    expect(audio.seeks).toEqual([10])
    audio.advance(12)
    video.seeking = true
    sync.correctDrift()
    expect(audio.seeks).toEqual([10])
  })

  it('на 3x глушить звук, а на 1x вирівнює його', () => {
    const { video, audio, sync } = setup()
    sync.setSound(0.5, false)
    sync.play()
    sync.setRate(3)
    expect([audio.paused, audio.muted, video.paused, video.playbackRate]).toEqual([true, true, false, 3])
    video.advance(30)
    sync.setRate(1)
    expect([audio.currentTime, audio.paused, audio.muted, audio.volume]).toEqual([30, false, false, 0.5])
  })

  it('звук у самому відео: окремий елемент мовчить і ні на що не впливає', () => {
    const { video, audio, sync } = setup(false)
    audio.readyState = 0
    sync.play()
    expect([video.paused, video.muted, audio.paused, sync.waiting]).toEqual([false, false, true, false])
    sync.setRate(4)
    expect(video.muted).toBe(true)
  })

  it('коротша звукова доріжка не зупиняє кінець відео', () => {
    const { video, audio, sync } = setup()
    audio.duration = 99.5
    audio.readyState = 2
    sync.play()
    video.advance(99.6)
    sync.update()
    expect([video.paused, sync.waiting]).toEqual([false, false])
    video.advance(100)
    video.ended = true
    sync.update()
    expect(sync.playing).toBe(false)
  })
})

describe('плеєр', () => {
  const stream = (id: string, height = 720): StreamInfo => ({
    videoUrl: `http://127.0.0.1/${id}`, audioUrl: `http://127.0.0.1/a${id}`, videoFormat: id, audioFormat: 'a', height, fps: 30, hasSound: true, durationSec: 2400
  })
  let video: FakeMedia
  let audio: FakeMedia
  let player: Player
  let state: PlayerState
  let failure: StreamFailure | null
  let requests: { exclude: string[]; refresh: boolean }[]
  let answer: (request: { exclude: string[]; refresh: boolean }) => StreamInfo | Promise<StreamInfo>
  const release = vi.fn()
  const flush = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0)

  beforeEach(() => {
    vi.useFakeTimers()
    release.mockClear()
    ;[video, audio] = [new FakeMedia(), new FakeMedia()]
    failure = null
    requests = []
    answer = () => stream(String(requests.length))
    const backend: PlayerBackend = {
      resolve: async (request) => (requests.push(request), answer(request)),
      failure: async () => failure,
      release
    }
    player = new Player(video, audio, backend, { quality: '720', position: 0 }, (next) => (state = next))
  })
  afterEach(() => {
    player.dispose()
    vi.useRealTimers()
  })

  it('403 тихо оновлює адреси один раз і повертає місце та відтворення', async () => {
    await player.open(true)
    player.seek(1234.5)
    video.advance(1240)
    video.emit('timeupdate')
    failure = 'expired'
    video.fail(4)
    audio.fail(4)
    await flush()
    expect(requests.map((r) => r.refresh)).toEqual([false, true])
    expect([video.src, video.currentTime, audio.currentTime]).toEqual(['http://127.0.0.1/2', 1240, 1240])
    expect([state.status, state.playing, video.paused]).toEqual(['ready', true, false])
  })

  it('на паузі після оновлення лишається на паузі', async () => {
    await player.open(false)
    player.seek(50)
    failure = 'expired'
    video.fail(2)
    await flush()
    expect([video.currentTime, video.paused, state.playing]).toEqual([50, true, false])
  })

  it('робить не більше двох оновлень поспіль, далі пробує інший формат і зупиняється', async () => {
    failure = 'expired'
    answer = ({ exclude }) => {
      if (exclude.length > 1) throw new ApiError('немає', 'format')
      return stream(`f${exclude.length}`)
    }
    await player.open(true)
    for (let i = 0; i < 8; i++) {
      video.fail(4)
      await flush()
    }
    expect(requests.filter((r) => r.refresh)).toHaveLength(2)
    expect(requests.at(-1)!.exclude).toEqual(['f0', 'f1'])
    expect([state.status, state.error?.code, state.playing]).toEqual(['error', 'network', false])
  })

  it('непідтримуваний формат замінює наступним і пояснює це', async () => {
    answer = ({ exclude }) => (exclude.includes('hi') ? stream('lo', 480) : stream('hi'))
    await player.open(true)
    video.fail(4)
    await flush()
    expect(requests.at(-1)).toMatchObject({ exclude: ['hi'], refresh: false })
    expect([state.status, state.stream?.height, state.note]).toEqual(['ready', 480, 'Формат 720p не відтворився, показуємо інший: 480p'])
  })

  it('зіпсований звук міняє звук, а не відео', async () => {
    await player.open(true)
    audio.fail(3)
    await flush()
    expect(requests.at(-1)!.exclude).toEqual(['a'])
  })

  it('коли форматів не лишилося, показує помилку замість вічного очікування', async () => {
    answer = ({ exclude }) => {
      if (exclude.length) throw new ApiError('нічого', 'format')
      return stream('x')
    }
    await player.open(true)
    video.fail(4)
    await flush()
    expect(state).toMatchObject({ status: 'error', error: { message: 'нічого', code: 'format' }, playing: false, waiting: false })
  })

  it('завислий потік оновлюється через 20 секунд', async () => {
    await player.open(true)
    video.readyState = 1
    await vi.advanceTimersByTimeAsync(19_000)
    expect(requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1500)
    expect(requests.map((r) => r.refresh)).toEqual([false, true])
  })

  it('відповідь на застарілий запит ігнорується', async () => {
    const waiting: ((info: StreamInfo) => void)[] = []
    answer = () => new Promise((resolve) => waiting.push(resolve))
    void player.open(true)
    player.setQuality('480')
    await flush()
    waiting[1]!(stream('new', 480))
    await flush()
    waiting[0]!(stream('old'))
    await flush()
    expect(video.src).toBe('http://127.0.0.1/new')
  })

  it('прев’ю відрізка зупиняється точно в кінці, а ручна перемотка це скасовує', async () => {
    await player.open(false)
    player.playRange(10, 15)
    expect([video.currentTime, state.playing]).toEqual([10, true])
    video.advance(15.04)
    player.frame()
    expect([video.currentTime, video.paused, state.playing]).toEqual([15, true, false])
    player.playRange(10, 15)
    player.seek(14)
    video.advance(16)
    player.frame()
    expect(state.playing).toBe(true)
  })

  it('швидке перетягування не надсилає кожну проміжну позицію', async () => {
    await player.open(false)
    video.seeks = []
    player.seek(100)
    video.seeking = true
    for (let i = 1; i <= 50; i++) player.seek(100 + i)
    expect(video.seeks).toEqual([100])
    expect(player.time).toBe(150)
    video.seeking = false
    video.emit('seeked')
    expect(video.seeks).toEqual([100, 150])
  })

  it('поки готується новий потік, старий мовчить, навіть якщо змінити швидкість', async () => {
    await player.open(true)
    answer = () => new Promise(() => {})
    player.setQuality('1080')
    player.sync.setRate(1.5)
    expect([video.paused, audio.paused, state.playing, state.status]).toEqual([true, true, true, 'loading'])
  })

  it('закриття зупиняє звук, очищає src і звільняє потоки', async () => {
    await player.open(true)
    player.dispose()
    expect([video.src, audio.src, video.paused, audio.paused]).toEqual(['', '', true, true])
    expect(release).toHaveBeenCalledOnce()
  })

  it('результат, що прийшов після закриття, не вмикає звук', async () => {
    let done = (_: StreamInfo): void => {}
    answer = () => new Promise((resolve) => (done = resolve))
    void player.open(true)
    await flush()
    player.dispose()
    done(stream('late'))
    await flush()
    expect([video.src, audio.src, audio.paused]).toEqual(['', '', true])
  })
})
