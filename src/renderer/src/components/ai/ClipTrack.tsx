import { t } from '@shared/i18n'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { playWindow, trimmed, type CutItem } from '@shared/cut'
import { formatClock } from '@shared/timecodes'
import { CONTEXT_MS, type Reel } from '../../lib/reel'

type Edge = 'start' | 'end'

/** Міні-таймлайн одного кліпу: межі можна тягнути, за ними видно по 3 секунди сусіднього відео. */
export function ClipTrack({ clip, reel, durationMs, playable, onTrim }: { clip: CutItem; reel: Reel; durationMs: number; playable: boolean; onTrim: (edge: Edge, toMs: number) => void }): ReactNode {
  const track = useRef<HTMLDivElement>(null)
  const [time, setTime] = useState(clip.startMs)
  const [draft, setDraft] = useState<{ edge: Edge; startMs: number; endMs: number } | null>(null)
  useEffect(() => {
    let frame = 0
    const tick = (): void => {
      setTime(reel.timeMs)
      frame = requestAnimationFrame(tick)
    }
    tick()
    return () => cancelAnimationFrame(frame)
  }, [reel])

  // Поки край тягнуть, масштаб стоїть на місці: він рахується від збережених меж.
  const view = playWindow(clip, CONTEXT_MS, durationMs)
  const { startMs, endMs } = draft ?? clip
  const percent = (ms: number): string => `${Math.min(100, Math.max(0, ((ms - view.startMs) / (view.endMs - view.startMs)) * 100))}%`
  const timeAt = (event: React.PointerEvent): number => {
    const box = track.current!.getBoundingClientRect()
    return view.startMs + Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)) * (view.endMs - view.startMs)
  }

  const handle = (edge: Edge): ReactNode => (
    <span
      data-edge={edge}
      title={`${edge === 'start' ? t('Початок') : t('Кінець')}: ${formatClock((edge === 'start' ? startMs : endMs) / 1000)}`}
      onPointerDown={(event) => {
        event.stopPropagation()
        event.currentTarget.setPointerCapture(event.pointerId)
        reel.pause()
        setDraft({ edge, startMs, endMs })
      }}
      onPointerMove={(event) => {
        if (draft?.edge !== edge) return
        const next = trimmed(draft, edge, timeAt(event), durationMs)
        if (!next) return
        setDraft({ edge, ...next })
        reel.seek(edge === 'start' ? next.startMs : next.endMs)
      }}
      onPointerUp={() => {
        if (!draft) return
        setDraft(null)
        onTrim(edge, edge === 'start' ? draft.startMs : draft.endMs)
      }}
      onPointerCancel={() => setDraft(null)}
      className={`absolute inset-y-0 z-10 flex w-3.5 cursor-ew-resize touch-none ${edge === 'start' ? '-translate-x-full justify-end' : 'justify-start'}`}
      style={{ left: percent(edge === 'start' ? startMs : endMs) }}
    >
      <span className={`bg-fg h-full w-1.5 ${edge === 'start' ? 'rounded-l-sm' : 'rounded-r-sm'}`} />
    </span>
  )

  return (
    <div
      ref={track}
      role="slider"
      tabIndex={-1}
      aria-label={t('Межі кліпу')}
      aria-valuemin={Math.round(view.startMs / 1000)}
      aria-valuemax={Math.round(view.endMs / 1000)}
      aria-valuenow={Math.round(time / 1000)}
      aria-valuetext={formatClock(time / 1000)}
      onPointerDown={(event) => {
        if (!playable) return
        event.currentTarget.setPointerCapture(event.pointerId)
        reel.seek(Math.min(endMs - 50, Math.max(startMs, timeAt(event))))
      }}
      onPointerMove={(event) => playable && !draft && event.buttons === 1 && reel.seek(Math.min(endMs - 50, Math.max(startMs, timeAt(event))))}
      className="bg-bg border-line relative h-8 min-w-40 flex-1 cursor-pointer touch-none overflow-hidden rounded-md border"
    >
      <span className="bg-fg/15 pointer-events-none absolute inset-y-0" style={{ left: percent(startMs), width: `calc(${percent(endMs)} - ${percent(startMs)})` }} />
      {playable && <span className="bg-fg pointer-events-none absolute inset-y-0 w-0.5 -translate-x-1/2" style={{ left: percent(time) }} />}
      {handle('start')}
      {handle('end')}
    </div>
  )
}
