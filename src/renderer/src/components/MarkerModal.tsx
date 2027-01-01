import { t } from '@shared/i18n'
import { Pause, Play, Repeat, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { previewUrl } from '@shared/media-url'
import { appendLines, removeLine, toLine } from '@shared/timecode-tools'
import { formatTime, parseTimecodes, type Segment } from '@shared/timecodes'
import type { HeatPoint, Source } from '@shared/types'
import { api } from '../lib/api'
import { errorText } from '../lib/format'
import { closeModal, editTimecodes, toast, useStore } from '../store'
import { Button, IconButton, Modal } from './ui'

/** Десята частка секунди: точно для монтажу й читабельно в імені файлу. */
const snap = (seconds: number): number => Math.round(seconds * 10) / 10
const label = (seconds: number | null): string => (seconds === null ? t('не задано') : formatTime(seconds * 1000))

function Timeline({
  duration,
  time,
  range,
  segments,
  heatmap,
  onSeek
}: {
  duration: number
  time: number
  range: { start: number | null; end: number | null }
  segments: Segment[]
  heatmap: HeatPoint[]
  onSeek: (time: number) => void
}): ReactNode {
  const track = useRef<HTMLDivElement>(null)
  const percent = (seconds: number): string => `${Math.min(100, Math.max(0, (seconds / duration) * 100))}%`
  const seek = (event: React.PointerEvent): void => {
    const box = track.current!.getBoundingClientRect()
    onSeek(Math.min(duration, Math.max(0, ((event.clientX - box.left) / box.width) * duration)))
  }
  const curve = heatmap.map((p) => `L${(((p.startSec + p.endSec) / 2 / duration) * 1000).toFixed(1)},${(40 - p.value * 36).toFixed(1)}`).join('')
  return (
    <div
      ref={track}
      role="slider"
      tabIndex={0}
      aria-label={t('Позиція у відео')}
      aria-valuemin={0}
      aria-valuemax={Math.round(duration)}
      aria-valuenow={Math.round(time)}
      aria-valuetext={formatTime(Math.floor(time) * 1000)}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId)
        seek(event)
      }}
      onPointerMove={(event) => event.buttons === 1 && seek(event)}
      className="bg-bg border-line relative h-14 cursor-pointer touch-none overflow-hidden rounded-md border"
    >
      {heatmap.length > 1 && (
        <svg viewBox="0 0 1000 40" preserveAspectRatio="none" aria-hidden className="absolute inset-x-0 top-0 h-10 w-full">
          <path d={`M0,40${curve}L1000,40Z`} className="fill-line-strong/70" />
        </svg>
      )}
      {segments.map((s) => (
        <span
          key={s.id}
          title={toLine(s.startMs, s.endMs, s.label)}
          className="bg-ok absolute bottom-1 h-2 rounded-sm"
          style={{ left: percent(s.startMs / 1000), width: `max(3px, ${percent((s.endMs - s.startMs) / 1000)})` }}
        />
      ))}
      {range.start !== null && (
        <span
          className="border-fg bg-fg/15 absolute inset-y-0 border-x"
          style={{ left: percent(range.start), width: percent(Math.max(0, (range.end ?? Math.max(time, range.start)) - range.start)) }}
        />
      )}
      <span className="bg-fg absolute inset-y-0 w-0.5 -translate-x-1/2" style={{ left: percent(time) }} />
    </div>
  )
}

function Editor({ projectId, source }: { projectId: string; source: Source }): ReactNode {
  const video = useRef<HTMLVideoElement>(null)
  const [duration, setDuration] = useState(0)
  const [time, setTime] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [start, setStart] = useState<number | null>(null)
  const [end, setEnd] = useState<number | null>(null)
  const [name, setName] = useState('')
  const [loop, setLoop] = useState(false)
  const { segments } = parseTimecodes(source.timecodes, source.meta?.durationSec ?? null)
  const valid = start !== null && end !== null && end > start

  const seek = (value: number): void => {
    const element = video.current
    if (!element) return
    element.currentTime = Math.min(element.duration || 0, Math.max(0, value))
    setTime(element.currentTime)
  }
  const toggle = (): void => void (video.current?.paused ? video.current.play().catch(() => {}) : video.current?.pause())
  const markStart = (): void => {
    const value = snap(video.current?.currentTime ?? 0)
    setStart(value)
    if (end !== null && end <= value) setEnd(null)
  }
  const markEnd = (): void => {
    const value = snap(video.current?.currentTime ?? 0)
    if (start === null || value > start) setEnd(value)
    else toast(t('Кінець має бути пізніше за початок'), 'info')
  }
  const add = (): void => {
    if (!valid) return toast(t('Спершу задайте початок і кінець'), 'info')
    if (segments.some((s) => s.startMs === start * 1000 && s.endMs === end * 1000)) return toast(t('Такий відрізок уже є'), 'info')
    void editTimecodes(projectId, source, (text) => appendLines(text, [toLine(start * 1000, end * 1000, name.trim())])).then((ok) => {
      if (!ok) return
      setStart(null)
      setEnd(null)
      setName('')
      setLoop(false)
    })
  }

  // Після Tab пробіл і Enter натискають вибрану кнопку, інакше керують розміткою, де б не був фокус.
  const tabbing = useRef(false)
  useEffect(() => {
    const onPointerDown = (): void => void (tabbing.current = false)
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.ctrlKey || event.altKey || event.metaKey) return
      if (event.code === 'Tab') return void (tabbing.current = true)
      if (tabbing.current && event.target instanceof HTMLButtonElement && ['Enter', 'Space'].includes(event.code)) return
      const typing = event.target instanceof HTMLInputElement
      if (event.code === 'Enter') {
        event.preventDefault()
        tabbing.current = false
        return add()
      }
      if (typing) return
      const now = video.current?.currentTime ?? 0
      // code, а не key: клавіші мають працювати і в українській розкладці.
      const actions: Record<string, () => void> = {
        Space: toggle,
        KeyK: toggle,
        KeyI: markStart,
        KeyO: markEnd,
        ArrowLeft: () => seek(now - (event.shiftKey ? 0.1 : 1)),
        ArrowRight: () => seek(now + (event.shiftKey ? 0.1 : 1)),
        KeyJ: () => seek(now - 10),
        KeyL: () => seek(now + 10)
      }
      const action = actions[event.code]
      if (!action) return
      event.preventDefault()
      tabbing.current = false
      action()
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('pointerdown', onPointerDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('pointerdown', onPointerDown)
    }
  })

  // timeupdate спрацьовує лише 4 рази на секунду, для плавного повзунка цього замало.
  useEffect(() => {
    if (!playing) return
    let frame = 0
    const tick = (): void => {
      const element = video.current
      if (element) {
        if (loop && valid && element.currentTime >= end) element.currentTime = start
        setTime(element.currentTime)
      }
      frame = requestAnimationFrame(tick)
    }
    tick()
    return () => cancelAnimationFrame(frame)
  }, [playing, loop, valid, start, end])

  return (
    <div className="space-y-3">
      <video
        ref={video}
        src={previewUrl(source.videoId!)}
        onLoadedMetadata={(event) => setDuration(event.currentTarget.duration)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onSeeked={(event) => setTime(event.currentTarget.currentTime)}
        onClick={toggle}
        className="h-[46vh] w-full rounded-lg bg-black"
      />
      {duration > 0 && (
        <Timeline duration={duration} time={time} range={{ start, end }} segments={segments} heatmap={source.meta?.heatmap ?? []} onSeek={seek} />
      )}
      <div className="flex flex-wrap items-center gap-2">
        <IconButton icon={playing ? Pause : Play} label={playing ? t('Пауза') : t('Відтворити')} className="size-8" onClick={toggle} />
        <span className="text-muted w-32 tabular-nums">
          {formatTime(Math.floor(time * 10) * 100)} / {formatTime(Math.floor(duration) * 1000)}
        </span>
        <Button title={t('Клавіша I')} onClick={markStart}>
          {t('Початок')}{' '}<span className="text-muted tabular-nums">{label(start)}</span>
        </Button>
        <Button title={t('Клавіша O')} onClick={markEnd}>
          {t('Кінець')}{' '}<span className="text-muted tabular-nums">{label(end)}</span>
        </Button>
        <IconButton
          icon={Repeat}
          label={t('Повторювати відрізок')}
          aria-pressed={loop}
          disabled={!valid}
          className={`size-8 ${loop ? 'bg-hover text-fg' : ''}`}
          onClick={() => {
            setLoop(!loop)
            if (!loop && start !== null) {
              seek(start)
              void video.current?.play().catch(() => {})
            }
          }}
        />
        <input
          value={name}
          maxLength={60}
          placeholder={t('Мітка, необов’язково')}
          aria-label={t('Мітка')}
          onChange={(event) => setName(event.target.value)}
          className="field min-w-32 flex-1"
        />
        <Button kind="primary" disabled={!valid} onClick={add}>{t('Додати')}</Button>
      </div>
      <p className="text-faint text-xs">{t('Пробіл: пауза · I: початок · O: кінець · Enter: додати · ← →: 1 с · Shift + ← →: 0,1 с · J, L: 10 с')}</p>
      {segments.length > 0 && (
        <ul className="border-line divide-line max-h-32 divide-y overflow-y-auto rounded-lg border">
          {segments.map((s) => (
            <li key={s.id} className="flex items-center gap-3 py-0.5 pr-1 pl-3">
              <button type="button" className="hover:text-fg text-muted min-w-0 flex-1 truncate text-left tabular-nums" onClick={() => seek(s.startMs / 1000)}>
                {formatTime(s.startMs)}–{formatTime(s.endMs)} {s.label}
              </button>
              <IconButton
                icon={Trash2}
                label={t('Прибрати відрізок')}
                onClick={() => void editTimecodes(projectId, source, (text) => removeLine(text, s.line))}
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** Розмітка відрізків просто у відео. Працює на легкій копії, самі кліпи качаються в повній якості. */
export function MarkerModal({ projectId, sourceId }: { projectId: string; sourceId: string }): ReactNode {
  const source = useStore((s) => s.projects.find((p) => p.id === projectId)?.sources.find((x) => x.id === sourceId))
  const progress = useStore((s) => s.preview)
  const [state, setState] = useState<'loading' | 'ready' | string>('loading')
  useEffect(() => {
    let open = true
    api.preparePreview(projectId, sourceId).then(
      () => open && setState('ready'),
      (error: unknown) => open && setState(errorText(error))
    )
    return () => void (open = false)
  }, [projectId, sourceId])
  if (!source?.videoId) return null

  const close = (): void => {
    if (state === 'loading') void api.cancelPreview()
    closeModal()
  }
  const percent = progress?.videoId === source.videoId ? Math.round(progress.percent) : 0
  return (
    <Modal title={source.meta?.title ?? t('Розмітка')} width={1000} onClose={close}>
      {state === 'ready' ? (
        <Editor projectId={projectId} source={source} />
      ) : state === 'loading' ? (
        <div className="py-24 text-center">
          <p className="tabular-nums">{t('Готуємо легку копію для перегляду ({0}%)', percent)}</p>
          <div className="bg-line mx-auto mt-4 h-px w-64">
            <div className="bg-fg h-full transition-[width] duration-300" style={{ width: `${percent}%` }} />
          </div>
          <p className="text-faint mt-4 text-xs">{t('Це потрібно один раз для кожного відео. Кліпи завантажаться у повній якості.')}</p>
        </div>
      ) : (
        <p role="alert" className="text-bad py-20 text-center select-text">
          {state}
        </p>
      )}
    </Modal>
  )
}
