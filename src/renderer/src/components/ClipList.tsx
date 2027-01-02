import { t, type TextKey } from '@shared/i18n'
import { Clapperboard, Combine, Download, FolderSearch, GripVertical, Play, RotateCw, Trash2 } from 'lucide-react'
import type { ReactNode } from 'react'
import { availableQuality, codecLabel, compatibilityIssues, resolutionLabel } from '@shared/media'
import { formatTime } from '@shared/timecodes'
import { QUALITIES, type Clip, type MediaInfo, type Project, type Source } from '@shared/types'
import { api } from '../lib/api'
import { allClips, formatBytes } from '../lib/format'
import { attempt, openModal, progressKey, useStore } from '../store'
import { Button, Checkbox, IconButton, Menu } from './ui'

export const STATUS_LABELS: Record<Clip['status'], TextKey> = {
  idle: 'Не завантажено',
  queued: 'В черзі',
  downloading: 'Завантаження',
  converting: 'Порізка / H.264 8-bit',
  checking: 'Перевірка',
  done: 'Готово',
  error: 'Помилка'
}
export const STATUS_COLORS: Record<Clip['status'], string> = {
  idle: 'text-faint',
  queued: 'text-muted',
  downloading: 'text-fg',
  converting: 'text-fg',
  checking: 'text-fg',
  done: 'text-ok',
  error: 'text-bad'
}

function Badge({ children, title, warn }: { children: ReactNode; title?: string; warn?: boolean }): ReactNode {
  return (
    <span
      title={title}
      className={`rounded border px-1.5 text-[11px] leading-[18px] whitespace-nowrap tabular-nums ${warn ? 'border-warn/35 text-warn' : 'border-line text-muted'}`}
    >
      {children}
    </span>
  )
}

/** Властивості файлу за даними ffprobe. Жовтим позначено лише те, на що варто зважити. */
function MediaBadges({ media, colorWarning }: { media: MediaInfo; colorWarning: boolean }): ReactNode {
  const issues = compatibilityIssues(media)
  return (
    <span className="flex flex-wrap gap-1">
      <Badge title={`${media.width}×${media.height}`}>{resolutionLabel(media)}</Badge>
      <Badge title={media.audioCodec ? t('Звук: {0}', media.audioCodec.toUpperCase()) : t('Без звуку')}>{codecLabel(media)}</Badge>
      {media.fps > 0 && <Badge title={t('{0} кадрів за секунду', media.fps)}>{Math.round(media.fps)} fps</Badge>}
      {colorWarning ? (
        <Badge warn title={t('Відео було в HDR, а ffmpeg не має фільтра zscale, тому кольори могли змінитися')}>{t('HDR→8-bit (перевір колір)')}</Badge>
      ) : media.hdr ? (
        <Badge warn title={t('Оригінал {0}. Відкривається в DaVinci та VLC, але не в Медіапрогравачі Windows', media.hdr)}>
          HDR {media.bitDepth}-bit
        </Badge>
      ) : (
        <Badge>SDR</Badge>
      )}
      {issues.length > 0 && !media.hdr && (
        <Badge warn title={t('Медіапрогравач Windows, CapCut або TikTok можуть не відкрити файл: {0}', issues.join(', '))}>{t('обмежена сумісність')}</Badge>
      )}
    </span>
  )
}

/** Качає один кліп в іншій якості, не змінюючи налаштувань проєкту. */
function QualityMenu({ projectId, source, clip }: { projectId: string; source: Source; clip: Clip }): ReactNode {
  const known = Boolean(source.meta?.qualities.length)
  return (
    <Menu
      trigger={(toggle, open) => (
        <IconButton
          icon={Clapperboard}
          label={clip.fileName ? t('Перекачати в іншій якості') : t('Скачати в іншій якості')}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={toggle}
        />
      )}
      items={QUALITIES.filter(({ value }) => value !== 'best').map(({ value, label }) => {
        const available = availableQuality(source.meta, value)
        return {
          label: !known ? label : available ? `${label}${available.fps ? `, ${available.fps} fps` : ''}` : `${label}, ${t('немає у цьому відео')}`,
          icon: Download,
          disabled: known && !available,
          onSelect: () => void attempt(() => api.retryClip(projectId, source.id, clip.id, value))
        }
      })}
    />
  )
}

function ClipRow({ projectId, source, clip }: { projectId: string; source: Source; clip: Clip }): ReactNode {
  const percent = useStore((s) => s.progress[progressKey(projectId, source.id, clip.id)])
  const running = clip.status === 'downloading' || clip.status === 'converting'
  const args = [projectId, source.id, clip.id] as const
  const ready = clip.fileName !== null && clip.status === 'done'
  const preview = (): void => openModal({ type: 'clip', projectId, sourceId: source.id, clipId: clip.id })
  return (
    <li
      className={`relative px-4 py-2 first:rounded-t-xl last:rounded-b-xl ${ready ? 'hover:bg-raised transition-colors' : ''}`}
      draggable={ready}
      onDragStart={(event) => {
        event.preventDefault()
        void attempt(() => api.dragClips(projectId, [{ sourceId: source.id, clipId: clip.id }]))
      }}
    >
      <div className="flex min-h-7 items-center gap-4">
        {clip.orphan ? (
          <span className="w-3.5 shrink-0" />
        ) : (
          <Checkbox
            label={t('Вибрати для скачування')}
            checked={clip.selected}
            onChange={(selected) => void attempt(() => api.selectClips(projectId, [{ sourceId: source.id, clipId: clip.id }], selected))}
          />
        )}
        <span className="text-faint w-4 shrink-0 text-right tabular-nums">{clip.orphan ? '·' : clip.number}</span>
        <button
          type="button"
          disabled={!ready}
          title={ready ? t('Переглянути. Кліп можна перетягнути в CapCut або DaVinci') : undefined}
          onClick={preview}
          className="enabled:hover:decoration-fg decoration-line-strong w-36 shrink-0 text-left tabular-nums underline-offset-3 enabled:underline"
        >
          {formatTime(clip.startMs)}–{formatTime(clip.endMs)}
        </button>
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
          <span className="text-muted max-w-full truncate empty:hidden" title={clip.fileName ?? clip.label}>
            {clip.orphan ? <span className="text-faint">{t('{0}немає у списку таймкодів', clip.label ? `${clip.label}, ` : '')}</span> : clip.label}
          </span>
          {clip.fileName && clip.media && <MediaBadges media={clip.media} colorWarning={clip.colorWarning} />}
        </span>
        <span className={`shrink-0 tabular-nums ${STATUS_COLORS[clip.status]}`}>
          {t(STATUS_LABELS[clip.status])}
          {running && percent !== undefined && ` (${Math.round(percent)}%)`}
        </span>
        <span className="text-muted w-17 shrink-0 text-right tabular-nums">{clip.fileName && formatBytes(clip.sizeBytes)}</span>
        <span className="flex w-28 shrink-0 justify-end">
          {!clip.orphan && source.videoId && (clip.status === 'done' || clip.status === 'idle' || clip.status === 'error') && (
            <QualityMenu projectId={projectId} source={source} clip={clip} />
          )}
          {clip.fileName ? (
            <>
              <IconButton icon={Play} label={t('Відкрити відео')} onClick={() => void attempt(() => api.openClip(...args))} />
              <IconButton icon={FolderSearch} label={t('Показати у папці')} onClick={() => void attempt(() => api.revealClip(...args))} />
              <IconButton
                icon={Trash2}
                label={t('Видалити файл')}
                disabled={clip.status !== 'done'}
                className="enabled:hover:text-bad"
                onClick={() => void attempt(() => api.deleteClip(...args), t('Файл переміщено в Кошик'))}
              />
            </>
          ) : (
            (clip.status === 'error' || clip.status === 'idle') && (
              <IconButton
                icon={clip.status === 'error' ? RotateCw : Download}
                label={clip.status === 'error' ? t('Спробувати ще раз') : t('Завантажити цей кліп')}
                disabled={!source.videoId}
                onClick={() => void attempt(() => api.retryClip(...args))}
              />
            )
          )}
        </span>
      </div>
      {clip.error && (
        <p className="text-bad mb-1 pl-9 text-xs select-text">
          {clip.fileName ? t('Не вдалося перекачати, попередній файл збережено. ') : ''}
          {clip.error}
        </p>
      )}
      {running && (
        <span
          role="progressbar"
          aria-label={t('Прогрес кліпу')}
          aria-valuenow={Math.round(percent ?? 0)}
          aria-valuemin={0}
          aria-valuemax={100}
          className="bg-line absolute inset-x-0 bottom-0 h-px"
        >
          <span className="bg-fg block h-full transition-[width] duration-300" style={{ width: `${percent ?? 0}%` }} />
        </span>
      )}
    </li>
  )
}

export function ClipList({ project }: { project: Project }): ReactNode {
  const clips = allClips(project)
  const done = clips.filter((c) => c.fileName).length
  const task = useStore((s) => s.task)
  const busy = useStore((s) => Boolean(s.queue.remaining[project.id]))
  const ready = project.sources.flatMap((s) =>
    s.clips.filter((c) => c.fileName && c.status === 'done' && !c.orphan).map((c) => ({ sourceId: s.id, clipId: c.id }))
  )
  const listed = project.sources.flatMap((s) => s.clips.filter((c) => !c.orphan).map((c) => ({ sourceId: s.id, clipId: c.id, selected: c.selected })))
  const allSelected = listed.every((c) => c.selected)
  return (
    <section aria-label={t('Кліпи')}>
      <div className="mb-2 flex min-h-7 items-center gap-2">
        <h2 className="font-medium">{t('Кліпи')}</h2>
        <span className="flex-1">
          {listed.length > 1 && (
            <Button kind="ghost" className="h-7 px-2 text-xs" onClick={() => void attempt(() => api.selectClips(project.id, listed, !allSelected))}>
              {allSelected ? t('Зняти вибір') : t('Вибрати всі')}
            </Button>
          )}
        </span>
        {ready.length > 1 && (
          <>
            <div
              draggable
              onDragStart={(event) => {
                event.preventDefault()
                void attempt(() => api.dragClips(project.id, ready))
              }}
              title={t('Затисніть і перетягніть на таймлайн CapCut або DaVinci')}
              className="text-muted hover:bg-hover hover:text-fg flex h-7 cursor-grab items-center gap-1.5 rounded-md px-2 text-xs transition-colors"
            >
              <GripVertical size={14} aria-hidden />
              {t('Перетягнути всі')}
            </div>
            <Button
              kind="ghost"
              icon={Combine}
              className="h-7 px-2 text-xs"
              disabled={busy || task !== null}
              onClick={() => void attempt(() => api.mergeClips(project.id))}
            >{t('Склеїти в один файл')}</Button>
          </>
        )}
        {clips.length > 0 && (
          <span className="text-muted text-xs tabular-nums">{t('{0} з {1} на диску', done, clips.length)}</span>
        )}
      </div>
      {clips.length ? (
        <div className="space-y-3">
          {project.sources.map(
            (source, index) =>
              source.clips.length > 0 && (
                <div key={source.id}>
                  {project.sources.length > 1 && (
                    <p className="text-muted mb-1.5 truncate text-xs">
                      {index + 1}. {source.meta?.title ?? (source.url || t('Без посилання'))}
                    </p>
                  )}
                  <ul className="border-line bg-card divide-line divide-y rounded-xl border">
                    {source.clips.map((clip) => (
                      <ClipRow key={clip.id} projectId={project.id} source={source} clip={clip} />
                    ))}
                  </ul>
                </div>
              )
          )}
        </div>
      ) : (
        <p className="border-line text-faint rounded-xl border border-dashed px-4 py-7 text-center">{t('Кліпи з’являться тут, щойно ви додасте таймкоди')}</p>
      )}
    </section>
  )
}
