import { t } from '@shared/i18n'
import { LoaderCircle, Pause, Play, Plus, Repeat, Volume2, VolumeX } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { detectSupport, type CodecSupport } from '@shared/codecs'
import { previewUrl } from '@shared/media-url'
import { appendLines, cleanLabelInput, rangeProblem, toLine } from '@shared/timecode-tools'
import { formatClock, parseTimecodes } from '@shared/timecodes'
import { PREVIEW_QUALITIES, type PreviewQuality, type Project, type Source } from '@shared/types'
import { api } from '../../lib/api'
import { errorText } from '../../lib/format'
import { usePlayerKeys } from '../../lib/keys'
import { Player, type PlayerState } from '../../lib/player'
import { MAX_AUDIBLE_RATE } from '../../lib/sync'
import { attempt, editTimecodes, openPlayer, toast, updateSettings, useStore } from '../../store'
import { Button, IconButton } from '../ui'
import { ErrorPanel, type PlayerError } from './ErrorPanel'
import { SegmentList } from './SegmentList'
import { Timeline, type Range } from './Timeline'

const RATES = [0.5, 1, 1.25, 1.5, 2, 3, 4]
const EMPTY: Range = { start: null, end: null }

/** Десята частка секунди: точно для монтажу й читабельно в імені файлу. */
const snap = (seconds: number): number => Math.round(seconds * 10) / 10
const ms = (seconds: number | null): number | null => (seconds === null ? null : Math.round(seconds * 1000))

let support: CodecSupport | null = null
/** Кодеки питаємо в самої збірки Electron, а не вгадуємо. */
const codecSupport = (): CodecSupport =>
  (support ??= detectSupport((mime) => document.createElement(mime.startsWith('audio') ? 'audio' : 'video').canPlayType(mime)))

/** Позиція та незбережене виділення переживають перемикання вкладок. */
const memory = new Map<string, { time: number; range: Range; label: string; stopAt?: number }>()

/** Програє відрізок: у вже відкритому плеєрі або відкриває його на цьому місці. */
export function playMoment(source: Source, start: number, end: number): void {
  const { player } = useStore.getState()
  if (player?.sourceId === source.id) return useStore.setState({ player: { ...player, request: { start, end } } })
  memory.set(`${source.id}/${source.videoId}`, { time: start, range: EMPTY, label: '', stopAt: end })
  openPlayer(source.id)
}

const savedSound = (): { volume: number; muted: boolean } => {
  const volume = Number(localStorage.getItem('playerVolume') ?? 1)
  return { volume: volume >= 0 && volume <= 1 ? volume : 1, muted: localStorage.getItem('playerMuted') === '1' }
}

const rangesOf = ({ buffered }: HTMLVideoElement): [number, number][] =>
  Array.from({ length: buffered.length }, (_, i) => [buffered.start(i), buffered.end(i)])

const compact = 'field h-8 w-auto cursor-pointer py-0 pr-1.5 pl-2'

/** Після вибору мишею фокус повертаємо сторінці, щоб клавіші плеєра працювали далі. */
const blur = (event: { currentTarget: HTMLElement }): void => event.currentTarget.blur()

function ActivePlayer({ project, source, compact: small }: { project: Project; source: Source; compact: boolean }): ReactNode {
  const videoId = source.videoId!
  const key = `${source.id}/${videoId}`
  const video = useRef<HTMLVideoElement>(null)
  const audio = useRef<HTMLAudioElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const quality = useStore((s) => s.settings?.previewQuality ?? '720')
  const modalOpen = useStore((s) => s.modal !== null)
  const copyPercent = useStore((s) => (s.preview?.videoId === videoId ? Math.round(s.preview.percent) : 0))

  const [player, setPlayer] = useState<Player | null>(null)
  const [state, setState] = useState<PlayerState | null>(null)
  const [time, setTime] = useState(memory.get(key)?.time ?? 0)
  const [buffered, setBuffered] = useState<[number, number][]>([])
  const [range, setRange] = useState<Range>(memory.get(key)?.range ?? EMPTY)
  const [label, setLabel] = useState(memory.get(key)?.label ?? '')
  const [loop, setLoop] = useState(false)
  const [rate, setRate] = useState(1)
  const [sound, setSound] = useState(savedSound)
  const [copying, setCopying] = useState(false)
  const draft = useRef({ range, label })
  draft.current = { range, label }

  useEffect(() => {
    const playerId = crypto.randomUUID()
    const created = new Player(
      video.current!,
      audio.current!,
      {
        resolve: (request) => api.resolveStream({ ...request, playerId, projectId: project.id, sourceId: source.id, support: codecSupport() }),
        failure: () => api.checkStream(playerId),
        release: () => void api.releaseStream(playerId).catch(() => {})
      },
      { quality: useStore.getState().settings?.previewQuality ?? '720', position: memory.get(key)?.time ?? 0 },
      setState
    )
    setPlayer(created)
    const from = memory.get(key)
    if (from?.stopAt !== undefined) created.playRange(from.time, from.stopAt)
    else void created.open(useStore.getState().player?.autoplay ?? false)
    // Повернення на вкладку відкриває те саме місце, але не вмикає звук саме.
    useStore.setState((s) => (s.player ? { player: { ...s.player, autoplay: false, request: undefined } } : {}))

    let frame = 0
    const tick = (): void => {
      setTime(created.frame())
      frame = requestAnimationFrame(tick)
    }
    tick()
    const element = video.current!
    // Відео, таймлайн і кнопки мають бути на екрані одразу, без прокручування.
    // Закріплений плеєр в «AI-розборі» видно й так, а прокрутка до нього сховала б майстер ключа.
    if (!small) root.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
    const poll = setInterval(
      () => setBuffered((old) => (JSON.stringify(old) === JSON.stringify(rangesOf(element)) ? old : rangesOf(element))),
      400
    )
    return () => {
      memory.set(key, { time: created.time, ...draft.current })
      cancelAnimationFrame(frame)
      clearInterval(poll)
      created.dispose()
    }
  }, [project.id, source.id, key])

  const request = useStore((s) => s.player?.request)
  useEffect(() => {
    if (player && request) player.playRange(request.start, request.end)
  }, [player, request])
  useEffect(() => player?.setQuality(quality), [player, quality])
  useEffect(() => player?.sync.setSound(sound.volume, sound.muted), [player, sound])
  useEffect(() => player?.sync.setRate(rate), [player, rate])
  useEffect(() => {
    if (modalOpen) player?.pause()
  }, [player, modalOpen])
  useEffect(() => {
    player?.setLoop(loop && range.start !== null && range.end !== null ? { start: range.start, end: range.end } : null)
  }, [player, loop, range])
  useEffect(() => () => void (copying && api.cancelPreview().catch(() => {})), [copying])

  const duration = state?.duration || (source.meta?.durationSec ?? 0)
  const { segments } = parseTimecodes(source.timecodes, source.meta?.durationSec ?? null)
  const ready = state?.status === 'ready'

  const seek = (value: number): void => player?.seek(value)
  const markStart = (): void => {
    const start = snap(player?.time ?? 0)
    setRange((r) => ({ start, end: r.end !== null && r.end <= start ? null : r.end }))
  }
  const markEnd = (): void => {
    const end = snap(player?.time ?? 0)
    if (range.start !== null && end <= range.start) return toast(t('Кінець має бути пізніше за початок'), 'info')
    setRange((r) => ({ ...r, end }))
  }
  /** Точний підгін: відео одразу показує новий край. */
  const nudge = (edge: 'start' | 'end', delta: number): void => {
    const value = range[edge]
    if (value === null) return
    const next = snap(Math.min(duration || Infinity, Math.max(0, value + delta)))
    const changed = { ...range, [edge]: next }
    if (changed.start !== null && changed.end !== null && changed.end <= changed.start) return
    setRange(changed)
    seek(next)
  }
  const add = (): void => {
    const [startMs, endMs] = [ms(range.start), ms(range.end)]
    const problem = rangeProblem(startMs, endMs, duration || null, segments)
    if (problem) return toast(problem, 'info')
    const line = toLine(startMs!, endMs!, cleanLabelInput(label))
    void editTimecodes(project.id, source, (text) => appendLines(text, [line])).then((ok) => {
      if (!ok) return
      setRange(EMPTY)
      setLabel('')
      setLoop(false)
      toast(t('Додано {0}', line))
    })
  }

  usePlayerKeys((shift) => {
    const step = (delta: number) => (): void => seek((player?.time ?? 0) + delta)
    return {
      Space: () => player?.toggle(),
      KeyK: () => player?.toggle(),
      ...(small ? {} : { KeyI: markStart, KeyO: markEnd, KeyA: add, Enter: add }),
      ArrowLeft: step(shift ? -1 : -5),
      ArrowRight: step(shift ? 1 : 5),
      Comma: step(-0.2),
      Period: step(0.2),
      KeyJ: step(-10),
      KeyL: step(10)
    }
  })

  const downloadCopy = async (): Promise<void> => {
    setCopying(true)
    try {
      await api.preparePreview(project.id, source.id)
      player?.openFile(previewUrl(videoId), source.meta?.durationSec ?? null)
    } catch (error) {
      toast(errorText(error), 'error')
    }
    setCopying(false)
  }
  const changeSound = (next: Partial<typeof sound>): void => {
    const value = { ...sound, ...next }
    setSound(value)
    localStorage.setItem('playerVolume', String(value.volume))
    localStorage.setItem('playerMuted', value.muted ? '1' : '0')
  }

  const edge = (name: 'start' | 'end', title: string, hint: string, mark: () => void): ReactNode => (
    <span className="flex items-center">
      <Button title={hint} disabled={!ready} onClick={mark} className="rounded-r-none">
        {title}
        <span className="text-muted min-w-16 text-right tabular-nums">{range[name] === null ? t('не задано') : formatClock(range[name])}</span>
      </Button>
      {[-0.5, 0.5].map((delta) => (
        <button
          key={delta}
          type="button"
          disabled={range[name] === null}
          aria-label={`${title} ${delta > 0 ? '+' : '−'}0.5`}
          title={`${title} ${delta > 0 ? '+' : '−'}0.5`}
          onClick={() => nudge(name, delta)}
          className="border-line text-muted enabled:hover:bg-hover enabled:hover:text-fg h-8 border border-l-0 px-1.5 text-xs tabular-nums transition-colors last:rounded-r-md disabled:opacity-40"
        >
          {delta > 0 ? '+' : '−'}0.5
        </button>
      ))}
    </span>
  )

  return (
    <div ref={root} className="scroll-mt-3 space-y-2.5">
      <div className={`relative flex items-center justify-center overflow-hidden rounded-lg bg-black ${small ? 'h-[clamp(130px,26vh,340px)]' : 'h-[clamp(200px,calc(100vh-490px),640px)]'}`}>
        <video
          ref={video}
          preload="auto"
          playsInline
          onClick={() => player?.toggle()}
          className={`size-full ${state?.status === 'error' ? 'invisible' : ''}`}
        />
        <audio ref={audio} preload="auto" hidden />
        {state?.status === 'error' && state.error ? (
          <div className="bg-card absolute inset-0 flex items-center justify-center overflow-y-auto">
            {copying ? (
              <p className="tabular-nums">{t('Готуємо копію для перегляду ({0}%)', copyPercent)}</p>
            ) : (
              <ErrorPanel project={project} error={state.error} onRetry={() => void player?.retry()} onCopy={() => void downloadCopy()} />
            )}
          </div>
        ) : (
          (!ready || state.waiting) && (
            <div aria-live="polite" className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/40">
              <LoaderCircle size={28} strokeWidth={1.5} className="animate-spin" aria-hidden />
              {!ready && <p className="text-muted">{t('Отримуємо відео з YouTube, зазвичай це 5–15 секунд')}</p>}
            </div>
          )
        )}
      </div>

      {duration > 0 && (
        // У вкладці «AI-розбір» плеєр закріплений: на низькому вікні шкала забрала б місце в кадрів.
        <div className={small ? '[@media(max-height:700px)]:hidden' : ''}>
          <Timeline
            duration={duration}
            time={time}
            range={range}
            buffered={buffered}
            segments={segments}
            heatmap={source.meta?.heatmap ?? []}
            onSeek={seek}
            onRange={setRange}
          />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-2 gap-y-2">
        <IconButton
          icon={state?.playing ? Pause : Play}
          label={state?.playing ? t('Пауза') : t('Відтворити')}
          disabled={state?.status === 'error'}
          className="size-8"
          onClick={() => player?.toggle()}
        />
        <span className="tabular-nums">
          {formatClock(time)} <span className="text-faint">/ {formatClock(duration)}</span>
        </span>
        <span className="text-faint min-w-0 flex-1 truncate text-xs" title={state?.note ?? undefined}>
          {rate > MAX_AUDIBLE_RATE ? t('На {0}x звук вимкнено', rate) : state?.note}
        </span>
        <IconButton
          icon={sound.muted || !sound.volume ? VolumeX : Volume2}
          label={sound.muted ? t('Увімкнути звук') : t('Вимкнути звук')}
          className="size-8"
          onClick={() => changeSound({ muted: !sound.muted })}
        />
        <input
          type="range"
          min={0}
          max={1}
          step={0.05}
          value={sound.muted ? 0 : sound.volume}
          aria-label={t('Гучність')}
          onChange={(event) => changeSound({ volume: Number(event.target.value), muted: false })}
          onPointerUp={blur}
          className="h-8 w-20 cursor-pointer accent-[#fafafa]"
        />
        <select
          value={rate}
          aria-label={t('Швидкість')}
          title={t('Швидкість')}
          className={compact}
          onChange={(event) => {
            setRate(Number(event.target.value))
            blur(event)
          }}
        >
          {RATES.map((value) => (
            <option key={value} value={value} className="bg-raised">{value}x</option>
          ))}
        </select>
        <select
          value={quality}
          aria-label={t('Якість перегляду')}
          title={ready && state.stream?.height ? t('Якість перегляду. Зараз {0}p, {1} fps', state.stream.height, state.stream.fps) : t('Якість перегляду')}
          className={compact}
          onChange={(event) => {
            const previewQuality = event.target.value as PreviewQuality
            void attempt(() => updateSettings({ previewQuality }))
            blur(event)
          }}
        >
          {PREVIEW_QUALITIES.map(({ value, label: text }) => (
            <option key={value} value={value} className="bg-raised">{text}</option>
          ))}
        </select>
      </div>

      {!small && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            {edge('start', t('Початок'), t('Клавіша I'), markStart)}
            {edge('end', t('Кінець'), t('Клавіша O'), markEnd)}
            <IconButton
              icon={Repeat}
              label={t('Повторювати відрізок')}
              aria-pressed={loop}
              disabled={range.start === null || range.end === null}
              className={`size-8 ${loop ? 'bg-hover text-fg' : ''}`}
              onClick={() => {
                setLoop(!loop)
                if (loop || range.start === null) return
                seek(range.start)
                player?.play()
              }}
            />
            <input
              value={label}
              maxLength={60}
              placeholder={t('Мітка, необов’язково')}
              aria-label={t('Мітка')}
              onChange={(event) => setLabel(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') event.currentTarget.blur()
                if (event.key !== 'Enter' || event.ctrlKey) return
                event.preventDefault()
                event.currentTarget.blur()
                add()
              }}
              className="field w-auto min-w-28 flex-1"
            />
            <Button kind="primary" icon={Plus} title="Enter" disabled={range.start === null || range.end === null} onClick={add}>{t('Додати кліп')}</Button>
          </div>
          <p className="text-faint text-xs">{t('Пробіл: пауза · I: початок · O: кінець · Enter або A: додати · ← →: 5 с · Shift + ← →: 1 с · , . : 0,2 с')}</p>
          <SegmentList projectId={project.id} source={source} onSeek={seek} onPlay={(start, end) => player?.playRange(start, end)} />
        </>
      )}
    </div>
  )
}

/** Поки відео не відкрили, показує обкладинку: потік просимо лише тоді, коли він справді потрібен. */
export function PlayerPanel({
  project,
  source,
  error,
  compact = false,
  onRetry
}: {
  project: Project
  source: Source
  error: PlayerError | null
  /** Лише перегляд, без розмітки: так плеєр показано над результатами AI-розбору. */
  compact?: boolean
  onRetry: () => void
}): ReactNode {
  const active = useStore((s) => s.player?.sourceId === source.id)
  const [broken, setBroken] = useState(false)
  const thumbnail = source.meta?.thumbnail
  useEffect(() => setBroken(false), [thumbnail])
  if (active && source.videoId) return <ActivePlayer key={source.videoId} project={project} source={source} compact={compact} />
  if (compact) return null
  const openAt = (time: number, stopAt?: number): void => {
    memory.set(`${source.id}/${source.videoId}`, { time, range: EMPTY, label: '', stopAt })
    openPlayer(source.id)
  }
  const frame = 'bg-raised relative flex h-[clamp(180px,calc(100vh-560px),420px)] w-full items-center justify-center overflow-hidden rounded-lg'
  return (
    <div className="space-y-2.5">
      {error ? (
        <div className={frame}>
          <ErrorPanel project={project} error={error} onRetry={onRetry} />
        </div>
      ) : source.videoId ? (
        <button type="button" aria-label={t('Дивитися відео')} onClick={() => openPlayer(source.id)} className={`group ${frame}`}>
          {thumbnail && !broken && (
            <img src={thumbnail} alt="" onError={() => setBroken(true)} className="absolute inset-0 size-full object-cover opacity-60 transition-opacity group-hover:opacity-75" />
          )}
          <span className="bg-fg text-bg relative flex size-14 items-center justify-center rounded-full">
            <Play size={22} className="ml-0.5 fill-current" aria-hidden />
          </span>
        </button>
      ) : (
        <p className="border-line text-faint rounded-lg border border-dashed px-4 py-10 text-center">{t('Вставте посилання, і відео відкриється тут без реклами')}</p>
      )}
      {source.timecodes.trim() && source.videoId && (
        <SegmentList
          projectId={project.id}
          source={source}
          onSeek={(start) => openAt(start)}
          onPlay={(start, end) => openAt(start, end)}
        />
      )}
    </div>
  )
}
