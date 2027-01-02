import { t } from '@shared/i18n'
import { Check, Download, Pencil, Play, RotateCw, Trash2, X } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { cleanLabelInput, rangeProblem, removeLine, replaceLine, toLine } from '@shared/timecode-tools'
import { formatTime, parseTime, parseTimecodes, type Segment } from '@shared/timecodes'
import type { Clip, Source } from '@shared/types'
import { api } from '../../lib/api'
import { attempt, editTimecodes, toast } from '../../store'
import { STATUS_COLORS, STATUS_LABELS } from '../ClipList'
import { Checkbox, IconButton } from '../ui'

function EditRow({ segment, onSave, onClose }: { segment: Segment; onSave: (startMs: number, endMs: number, label: string) => void; onClose: () => void }): ReactNode {
  const [start, setStart] = useState(formatTime(segment.startMs))
  const [end, setEnd] = useState(formatTime(segment.endMs))
  const [label, setLabel] = useState(segment.label)
  const save = (): void => {
    const [startMs, endMs] = [parseTime(start.trim()), parseTime(end.trim())]
    if (startMs === null || endMs === null) return toast(t('Час має бути у вигляді 01:20 або 1:02:03.5'), 'info')
    onSave(startMs, endMs, cleanLabelInput(label))
  }
  const field = (name: string, value: string, set: (value: string) => void, className: string, autoFocus = false): ReactNode => (
    <input
      value={value}
      autoFocus={autoFocus}
      aria-label={name}
      placeholder={name}
      maxLength={60}
      spellCheck={false}
      onChange={(event) => set(event.target.value)}
      className={`field h-7 tabular-nums ${className}`}
    />
  )
  return (
    <form
      className="flex items-center gap-2 py-1 pr-1.5 pl-3"
      onSubmit={(event) => {
        event.preventDefault()
        save()
      }}
      onKeyDown={(event) => event.key === 'Escape' && onClose()}
    >
      {field(t('Початок'), start, setStart, 'w-24', true)}
      {field(t('Кінець'), end, setEnd, 'w-24')}
      {field(t('Мітка'), label, setLabel, 'min-w-0 flex-1')}
      <IconButton icon={Check} label={t('Зберегти')} type="submit" />
      <IconButton icon={X} label={t('Скасувати')} onClick={onClose} />
    </form>
  )
}

/** Ті самі відрізки, що й у вкладці «Текст», але з діями плеєра. */
export function SegmentList({
  projectId,
  source,
  onSeek,
  onPlay
}: {
  projectId: string
  source: Source
  onSeek: (seconds: number) => void
  onPlay: (start: number, end: number) => void
}): ReactNode {
  const [editing, setEditing] = useState<string | null>(null)
  const durationSec = source.meta?.durationSec ?? null
  const { segments } = parseTimecodes(source.timecodes, durationSec)
  const clips = new Map(source.clips.map((clip) => [clip.id, clip]))
  if (!segments.length) {
    return <p className="text-faint py-1 text-xs">{t('Відрізків ще немає. Натисніть I на початку моменту, O в кінці та Enter, щоб додати.')}</p>
  }

  const save = (segment: Segment, startMs: number, endMs: number, label: string): void => {
    const problem = rangeProblem(startMs, endMs, durationSec, segments, segment.id)
    if (problem) return toast(problem, 'info')
    void editTimecodes(projectId, source, (text) => replaceLine(text, segment.line, toLine(startMs, endMs, label))).then((ok) => ok && setEditing(null))
  }

  const row = (segment: Segment, clip: Clip | undefined): ReactNode => (
    <div className="group flex items-center gap-2.5 py-1 pr-1.5 pl-3">
      {clip && (
        <Checkbox
          label={t('Вибрати для скачування')}
          checked={clip.selected}
          onChange={(selected) => void attempt(() => api.selectClips(projectId, [{ sourceId: source.id, clipId: clip.id }], selected))}
        />
      )}
      <button
        type="button"
        title={t('Перейти на початок')}
        onClick={() => onSeek(segment.startMs / 1000)}
        className="hover:text-fg text-muted flex min-w-0 flex-1 items-baseline gap-3 text-left transition-colors"
      >
        <span className="text-fg shrink-0 tabular-nums">
          {formatTime(segment.startMs)}–{formatTime(segment.endMs)}
        </span>
        <span className="truncate">{segment.label}</span>
      </button>
      {clip && clip.status !== 'idle' && (
        <span title={clip.error ?? undefined} className={`shrink-0 text-xs ${STATUS_COLORS[clip.status]}`}>
          {t(STATUS_LABELS[clip.status])}
        </span>
      )}
      <span className="flex shrink-0">
        <IconButton icon={Play} label={t('Прев’ю')} onClick={() => onPlay(segment.startMs / 1000, segment.endMs / 1000)} />
        <IconButton icon={Pencil} label={t('Редагувати')} onClick={() => setEditing(segment.id)} />
        <IconButton
          icon={clip?.fileName ? RotateCw : Download}
          label={clip?.fileName ? t('Перекачати цей кліп') : t('Завантажити цей кліп')}
          disabled={!clip || !['idle', 'error', 'done'].includes(clip.status)}
          onClick={() => void attempt(() => api.retryClip(projectId, source.id, segment.id))}
        />
        <IconButton
          icon={Trash2}
          label={t('Прибрати відрізок')}
          onClick={() => void editTimecodes(projectId, source, (text) => removeLine(text, segment.line))}
        />
      </span>
    </div>
  )

  return (
    <ul aria-label={t('Відрізки')} className="border-line divide-line max-h-52 divide-y overflow-y-auto rounded-lg border">
      {segments.map((segment) => (
        <li key={segment.id}>
          {editing === segment.id ? (
            <EditRow segment={segment} onClose={() => setEditing(null)} onSave={(start, end, label) => save(segment, start, end, label)} />
          ) : (
            row(segment, clips.get(segment.id))
          )}
        </li>
      ))}
    </ul>
  )
}
