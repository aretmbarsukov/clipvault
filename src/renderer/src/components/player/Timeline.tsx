import { t } from '@shared/i18n'
import { useRef, type ReactNode } from 'react'
import { toLine } from '@shared/timecode-tools'
import { formatClock, type Segment } from '@shared/timecodes'
import type { HeatPoint } from '@shared/types'

export interface Range {
  start: number | null
  end: number | null
}

/** Найкоротший відрізок, який можна залишити ручками. */
const MIN_LENGTH = 0.1

export function Timeline({
  duration,
  time,
  range,
  buffered,
  segments,
  heatmap,
  onSeek,
  onRange
}: {
  duration: number
  time: number
  range: Range
  buffered: [number, number][]
  segments: Segment[]
  heatmap: HeatPoint[]
  onSeek: (time: number) => void
  onRange: (range: Range) => void
}): ReactNode {
  const track = useRef<HTMLDivElement>(null)
  const percent = (seconds: number): string => `${Math.min(100, Math.max(0, (seconds / duration) * 100))}%`
  const timeAt = (event: React.PointerEvent): number => {
    const box = track.current!.getBoundingClientRect()
    return Math.min(duration, Math.max(0, ((event.clientX - box.left) / box.width) * duration))
  }
  const seek = (event: React.PointerEvent): void => onSeek(timeAt(event))

  const drag = (edge: 'start' | 'end') => (event: React.PointerEvent): void => {
    event.stopPropagation()
    if (event.type === 'pointerdown') event.currentTarget.setPointerCapture(event.pointerId)
    else if (event.buttons !== 1) return
    const value = Math.round(timeAt(event) * 10) / 10
    const next =
      edge === 'start'
        ? Math.min(value, range.end === null ? duration : range.end - MIN_LENGTH)
        : Math.max(value, (range.start ?? 0) + MIN_LENGTH)
    onRange({ ...range, [edge]: Math.max(0, Math.round(next * 10) / 10) })
    onSeek(next)
  }
  const handle = (edge: 'start' | 'end', value: number, label: string): ReactNode => (
    <span
      title={`${label}: ${formatClock(value)}`}
      data-edge={edge}
      onPointerDown={drag(edge)}
      onPointerMove={drag(edge)}
      className={`absolute inset-y-0 z-10 flex w-3 cursor-ew-resize touch-none ${edge === 'start' ? '-translate-x-full justify-end' : 'justify-start'}`}
      style={{ left: percent(value) }}
    >
      <span className={`bg-fg h-full w-1.5 ${edge === 'start' ? 'rounded-l-sm' : 'rounded-r-sm'}`} />
    </span>
  )

  const curve = heatmap
    .map((p) => `L${(((p.startSec + p.endSec) / 2 / duration) * 1000).toFixed(1)},${(40 - p.value * 36).toFixed(1)}`)
    .join('')
  return (
    <div
      ref={track}
      role="slider"
      tabIndex={0}
      aria-label={t('Позиція у відео')}
      aria-valuemin={0}
      aria-valuemax={Math.round(duration)}
      aria-valuenow={Math.round(time)}
      aria-valuetext={formatClock(time)}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId)
        seek(event)
      }}
      onPointerMove={(event) => event.buttons === 1 && seek(event)}
      className="bg-bg border-line relative h-15 cursor-pointer touch-none overflow-hidden rounded-md border"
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
          onPointerDown={(event) => {
            event.stopPropagation()
            onSeek(s.startMs / 1000)
          }}
          className="bg-ok/80 hover:bg-ok absolute bottom-1.5 h-3 rounded-sm"
          style={{ left: percent(s.startMs / 1000), width: `max(5px, ${percent((s.endMs - s.startMs) / 1000)})` }}
        />
      ))}
      {buffered.map(([from, to]) => (
        <span key={from} data-buffered className="bg-muted/60 absolute bottom-0 h-0.5" style={{ left: percent(from), width: percent(to - from) }} />
      ))}
      {range.start !== null && (
        <span
          className="bg-fg/15 pointer-events-none absolute inset-y-0"
          style={{ left: percent(range.start), width: percent(Math.max(0, (range.end ?? Math.max(time, range.start)) - range.start)) }}
        />
      )}
      <span className="bg-fg pointer-events-none absolute inset-y-0 w-0.5 -translate-x-1/2" style={{ left: percent(time) }} />
      {range.start !== null && handle('start', range.start, t('Початок'))}
      {range.end !== null && handle('end', range.end, t('Кінець'))}
    </div>
  )
}
