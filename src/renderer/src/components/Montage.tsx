import { t } from '@shared/i18n'
import { ArrowDown, ArrowUp, ChevronRight, Clapperboard, FolderSearch, GripVertical, LoaderCircle, Music2, Play, RefreshCw, X } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { slotSeconds, SOUND_MODES, type EdlSlot, type ExportOptions } from '@shared/edl'
import type { RenderForecast } from '@shared/forecast'
import { formatTime, parseTimecodes } from '@shared/timecodes'
import type { Clip, Project, Source } from '@shared/types'
import { api } from '../lib/api'
import { useForecast } from '../lib/forecast'
import { clipsCount, formatBytes, formatDateTime, formatSeconds } from '../lib/format'
import { renderSources, renderSummary } from '../lib/summary'
import { attempt, openModal, toast, useStore } from '../store'
import { SpaceWarning } from './DownloadModal'
import { ExportQuality } from './Quality'
import { Button, Checkbox, IconButton, Select, Toggle } from './ui'

const rangeText = ({ sourceStart, sourceEnd }: EdlSlot): string => `${formatTime(Math.round(sourceStart * 1000))}–${formatTime(Math.round(sourceEnd * 1000))}`

/** Межі слота тим самим записом, що й таймкоди: 02:13.5–02:16. */
function RangeField({ slot, durationSec, disabled, onChange }: { slot: EdlSlot; durationSec: number | null; disabled: boolean; onChange: (patch: Partial<EdlSlot>) => void }): ReactNode {
  const input = useRef<HTMLInputElement>(null)
  const text = rangeText(slot)
  useEffect(() => {
    if (input.current) input.current.value = text
  }, [text])
  const commit = (value: string): void => {
    if (value.trim() === text) return
    const { segments, issues } = parseTimecodes(value, durationSec)
    if (segments[0]) return onChange({ sourceStart: segments[0].startMs / 1000, sourceEnd: segments[0].endMs / 1000 })
    if (input.current) input.current.value = text
    if (issues[0]) toast(issues[0].message, 'error')
  }
  return (
    <input
      ref={input}
      defaultValue={text}
      disabled={disabled}
      aria-label={t('Межі кліпу')}
      title={t('Межі можна змінити. Скачані секунди вдруге не качаються')}
      onBlur={(event) => commit(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur()
        if (event.key === 'Escape') {
          event.currentTarget.value = text
          event.currentTarget.blur()
        }
      }}
      className="hover:border-line focus:border-line-strong focus:bg-bg h-7 w-40 shrink-0 rounded-md border border-transparent bg-transparent px-1.5 tabular-nums transition-colors select-text focus:outline-none disabled:opacity-60"
    />
  )
}

interface RowProps {
  slot: EdlSlot
  index: number
  last: boolean
  source: Source
  clip: Clip | undefined
  media: RenderForecast['slots'][number] | undefined
  disabled: boolean
  dragged: boolean
  onDrag: (state: 'start' | 'over' | 'end') => void
  onMove: (step: 1 | -1) => void
  onChange: (patch: Partial<EdlSlot>) => void
  onPlay: (() => void) | null
}

function SlotRow({ slot, index, last, source, clip, media, disabled, dragged, onDrag, onMove, onChange, onPlay }: RowProps): ReactNode {
  return (
    <li
      draggable={!disabled}
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = 'move'
        onDrag('start')
      }}
      onDragOver={(event) => {
        event.preventDefault()
        onDrag('over')
      }}
      onDragEnd={() => onDrag('end')}
      className={`flex h-10 items-center gap-2 px-3 transition-colors ${dragged ? 'bg-hover' : ''}`}
    >
      <GripVertical size={14} className={`shrink-0 ${disabled ? 'text-line-strong' : 'text-faint cursor-grab'}`} aria-hidden />
      <Checkbox label={t('Взяти в ролик')} checked={slot.enabled} onChange={(enabled) => onChange({ enabled })} />
      <span className={`flex min-w-0 flex-1 items-center gap-2 ${slot.enabled ? '' : 'opacity-45'}`}>
        <span className="text-faint w-5 shrink-0 text-right tabular-nums">{index + 1}</span>
        <RangeField slot={slot} durationSec={source.meta?.durationSec ?? null} disabled={disabled} onChange={onChange} />
        <span className="text-muted w-12 shrink-0 text-right tabular-nums">{t('{0} с', formatSeconds(slotSeconds(slot)))}</span>
        <span className="text-muted min-w-0 flex-1 truncate" title={clip?.label || source.meta?.title}>{clip?.label || source.meta?.title}</span>
        {media?.label && (
          <span className="text-faint shrink-0 text-xs tabular-nums" title={media.local ? t('Оригінал уже на диску') : t('Буде скачано перед рендером')}>
            {media.label}
            {!media.local && <span className="text-warn">{` ${t('докачати')}`}</span>}
          </span>
        )}
      </span>
      <button
        type="button"
        aria-pressed={slot.speed === 0.5}
        disabled={disabled}
        title={t('Сповільнити вдвічі')}
        onClick={() => onChange({ speed: slot.speed === 0.5 ? 1 : 0.5 })}
        className={`h-6 shrink-0 rounded border px-1.5 text-xs tabular-nums transition-colors disabled:opacity-50 ${slot.speed === 0.5 ? 'border-line-strong bg-hover text-fg' : 'border-line text-faint enabled:hover:text-fg'}`}
      >
        0,5×
      </button>
      <span className="flex shrink-0">
        <IconButton icon={ArrowUp} label={t('Вище')} disabled={disabled || index === 0} onClick={() => onMove(-1)} />
        <IconButton icon={ArrowDown} label={t('Нижче')} disabled={disabled || last} onClick={() => onMove(1)} />
        <IconButton icon={Play} label={t('Переглянути кліп')} disabled={!onPlay} onClick={onPlay ?? undefined} />
      </span>
    </li>
  )
}

/** «AI-монтаж → Експорт»: кліпи за порядком, музика й окремий вибір якості готового ролика. */
export function MontageSection({ project, busy }: { project: Project; busy: boolean }): ReactNode {
  const { montage } = project
  const [open, setOpen] = useState(() => project.renders.length > 0)
  const task = useStore((s) => s.task)
  const rendering = task?.projectId === project.id
  // Під час перетягування порядок живе лише на екрані, зберігаємо його один раз наприкінці.
  const [order, setOrder] = useState<{ slots: EdlSlot[]; id: string } | null>(null)
  const slots = order?.slots ?? montage.slots
  const used = montage.slots.filter((s) => s.enabled)
  const locked = busy || rendering

  const { options } = project
  const key = open && used.length
    ? JSON.stringify([montage.slots, montage.export, montage.music?.name, options.quality, options.fpsCap, options.color, options.noAudio, rendering, project.sources.map((s) => [s.meta?.streams.length, s.clips.map((c) => [c.fileName, c.media?.height])])])
    : null
  const { data, error, loading, reload } = useForecast(key, () => api.previewRender(project.id))
  if (!montage.slots.length && !project.renders.length) return null

  const save = (next: EdlSlot[]): Promise<boolean> => attempt(() => api.updateMontage(project.id, { slots: next }))
  const patch = (id: string, change: Partial<EdlSlot>): void => void save(montage.slots.map((s) => (s.id === id ? { ...s, ...change } : s)))
  const move = (list: EdlSlot[], from: number, to: number): EdlSlot[] => {
    const next = [...list]
    next.splice(to, 0, ...next.splice(from, 1))
    return next
  }
  const drag = (slot: EdlSlot, state: 'start' | 'over' | 'end'): void => {
    if (state === 'start') setOrder({ slots: montage.slots, id: slot.id })
    else if (state === 'over' && order && order.id !== slot.id) {
      setOrder({ ...order, slots: move(order.slots, order.slots.findIndex((s) => s.id === order.id), order.slots.findIndex((s) => s.id === slot.id)) })
    } else if (state === 'end' && order) void save(order.slots).finally(() => setOrder(null))
  }
  const change = (value: Partial<ExportOptions>): void => void attempt(() => api.updateMontage(project.id, { export: value }))
  const { music } = montage
  const summary = data && used.length ? `${data.plan.width}×${data.plan.height} · ${data.plan.fps} fps · ${t('{0} с', formatSeconds(data.durationSec))}` : null

  return (
    <section aria-label={t('Монтаж і експорт')} className="border-line bg-card rounded-xl border">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex w-full items-center gap-2.5 rounded-xl px-4 py-3 text-left">
        <ChevronRight size={15} className={`text-muted shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} aria-hidden />
        <span className="shrink-0 font-medium">{t('Монтаж і експорт')}</span>
        <span className="text-muted min-w-0 flex-1 truncate text-right text-xs">{!open && t('Зібрати {0} в один ролик для TikTok', clipsCount(used.length))}</span>
      </button>
      {open && (
        <div className="space-y-5 px-4 pt-1 pb-5">
          {montage.slots.length > 0 && (
            <ul aria-label={t('Кліпи ролика')} onDrop={(event) => event.preventDefault()} className="border-line divide-line max-h-80 divide-y overflow-y-auto rounded-lg border">
              {slots.map((slot, index) => {
                const source = project.sources.find((s) => s.id === slot.sourceId)
                if (!source) return null
                const clip = source.clips.find((c) => c.id === slot.clipId)
                return (
                  <SlotRow
                    key={slot.id}
                    slot={slot}
                    index={index}
                    last={index === slots.length - 1}
                    source={source}
                    clip={clip}
                    media={data?.slots.find((m) => m.id === slot.id)}
                    disabled={locked}
                    dragged={order?.id === slot.id}
                    onDrag={(state) => drag(slot, state)}
                    onMove={(step) => void save(move(montage.slots, index, index + step))}
                    onChange={(value) => patch(slot.id, value)}
                    onPlay={clip?.fileName ? () => openModal({ type: 'clip', projectId: project.id, sourceId: source.id, clipId: clip.id }) : null}
                  />
                )
              })}
            </ul>
          )}

          <div className="grid grid-cols-2 items-start gap-4">
            <div>
              <span className="text-muted mb-1.5 block text-xs">{t('Музика')}</span>
              <div className="flex gap-2">
                <Button icon={Music2} disabled={locked} className="min-w-0 flex-1 justify-start" title={music?.path} onClick={() => void attempt(() => api.pickMusic(project.id))}>
                  <span className="truncate">{music?.name ?? t('Обрати файл')}</span>
                </Button>
                {music && <IconButton icon={X} label={t('Прибрати музику')} disabled={locked} className="size-8" onClick={() => void attempt(() => api.removeMusic(project.id))} />}
              </div>
            </div>
            <div className="space-y-3">
              <Select label={t('Звук')} value={montage.export.sound} options={SOUND_MODES} disabled={locked} onChange={(sound) => change({ sound })} />
              {music && montage.export.sound === 'both' && (
                <Toggle label={t('Стишувати музику, коли реве мотор')} checked={montage.export.duck} disabled={locked} onChange={(duck) => change({ duck })} />
              )}
            </div>
          </div>

          <ExportQuality value={montage.export} mbps={data?.plan.mbps} disabled={locked} onChange={change} />

          {data && !data.enough && <SpaceWarning {...data} onCleared={() => reload()} />}
          {data && data.warnings.length > 0 && (
            <ul className="border-warn/30 bg-warn/5 text-warn space-y-1 rounded-lg border px-3.5 py-2.5">
              {data.warnings.map((text) => (
                <li key={text}>{text}</li>
              ))}
            </ul>
          )}
          {error && <p className="text-bad select-text">{error}</p>}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-muted flex min-h-8 min-w-60 flex-1 items-center gap-2 tabular-nums" aria-live="polite">
              {summary && (
                <span>
                  <span className="text-fg">{summary}</span>
                  {` · ${t('близько {0}', formatBytes(data!.outputBytes))}`}
                  {data!.missing > 0 && ` · ${t('спершу докачаємо {0} ({1})', clipsCount(data!.missing), formatBytes(data!.downloadBytes))}`}
                </span>
              )}
              {loading && <LoaderCircle size={14} className="text-faint animate-spin" aria-label={t('Рахуємо')} />}
            </p>
            <div className="ml-auto flex gap-3">
              <Button icon={RefreshCw} disabled={locked} onClick={() => openModal({ type: 'download', projectId: project.id, scope: { kind: 'all' } })}>{t('Перекачати або змінити якість')}</Button>
              <Button kind="primary" icon={Clapperboard} disabled={locked || task !== null || !used.length || data?.enough === false} onClick={() => void attempt(() => api.renderMontage(project.id))}>{t('Зібрати ролик')}</Button>
            </div>
          </div>

          {project.renders.length > 0 && (
            <ul aria-label={t('Готові ролики')} className="border-line divide-line divide-y border-t">
              {project.renders.map((render) => (
                <li key={render.id} className="flex items-center gap-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium" title={formatDateTime(render.createdAt)}>{render.fileName}</p>
                    <p className="text-muted tabular-nums select-text">{renderSummary(render)}</p>
                    <p className="text-faint text-xs tabular-nums select-text">{renderSources(render)}</p>
                  </div>
                  <span className="text-muted tabular-nums">{formatBytes(render.sizeBytes)}</span>
                  <span className="flex">
                    <IconButton icon={Play} label={t('Відкрити ролик')} onClick={() => void attempt(() => api.openRender(project.id, render.id))} />
                    <IconButton icon={FolderSearch} label={t('Показати у папці')} onClick={() => void attempt(() => api.revealRender(project.id, render.id))} />
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  )
}
