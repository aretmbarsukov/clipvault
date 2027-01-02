import { t, translate } from '@shared/i18n'
import { ChevronDown, ChevronRight, CopyPlus, Download, Ellipsis, FolderOpen, Pencil, Plus, RotateCw, Square, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { Analysis } from '@shared/ai'
import { cutItems, cutSummary } from '@shared/cut'
import { formatTime, parseTimecodes } from '@shared/timecodes'
import { COLOR_MODES, FPS_CAPS, QUALITIES, type ColorMode, type FpsCap, type Quality } from '@shared/quality'
import type { DownloadOptions, Project, ProjectStatus } from '@shared/types'
import { api } from '../lib/api'
import { allClips, clipsCount, files, formatBytes, formatDate, formatDateTime, STATUS } from '../lib/format'
import { attempt, openModal, selectProject, startDownloads, useStore } from '../store'
import { ClipList } from './ClipList'
import { useDownloadForecast } from './DownloadModal'
import { MontageSection } from './Montage'
import { describeOptions, OptionsForm } from './Options'
import { SourceCard } from './SourceCard'
import { Button, IconButton, Menu } from './ui'

function Title({ project, editing, setEditing }: { project: Project; editing: boolean; setEditing: (value: boolean) => void }): ReactNode {
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (editing) input.current?.select()
  }, [editing])

  if (!editing) {
    return (
      <h1 className="min-w-0">
        <button
          type="button"
          title={t('Перейменувати')}
          onClick={() => setEditing(true)}
          className="hover:bg-raised -mx-1.5 block max-w-full truncate rounded-md px-1.5 text-left text-xl leading-8 font-semibold transition-colors"
        >
          {project.name}
        </button>
      </h1>
    )
  }
  const save = (name: string): void => {
    setEditing(false)
    if (name.trim() && name.trim() !== project.name) void attempt(() => api.updateProject(project.id, { name }))
  }
  return (
    <input
      ref={input}
      autoFocus
      defaultValue={project.name}
      maxLength={120}
      aria-label={t('Назва проєкту')}
      onBlur={(event) => save(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur()
        if (event.key === 'Escape') {
          event.currentTarget.value = project.name
          event.currentTarget.blur()
        }
      }}
      className="bg-raised -mx-1.5 h-8 w-full min-w-0 rounded-md px-1.5 text-xl font-semibold select-text focus:outline-none"
    />
  )
}

function Header({ project, busy }: { project: Project; busy: boolean }): ReactNode {
  const [editing, setEditing] = useState(false)
  const [note, setNote] = useState(project.note)
  const hasFiles = allClips(project).some((c) => c.fileName)

  const setStatus = (status: ProjectStatus): void => {
    // «Очищено» означає, що файлів немає, тому спершу пропонуємо їх прибрати.
    if (status === 'cleaned' && hasFiles) openModal({ type: 'cleanup', projectIds: [project.id], bulk: false })
    else void attempt(() => api.updateProject(project.id, { status }))
  }
  const duplicate = (): Promise<boolean> =>
    attempt(async () => selectProject((await api.duplicateProject(project.id)).id), t('Проєкт продубльовано'))

  return (
    <header className="border-line shrink-0 border-b px-8 pb-4">
      <div className="mx-auto max-w-230">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <Title project={project} editing={editing} setEditing={setEditing} />
          </div>
          <div className="flex items-center gap-2">
            <Menu
              trigger={(toggle, open) => (
                <Button aria-haspopup="menu" aria-expanded={open} title={t('Змінити статус')} disabled={busy} onClick={toggle}>
                  <span className={`size-1.5 rounded-full ${STATUS[project.status].dot}`} aria-hidden />
                  <span className={project.status === 'done' ? 'text-ok' : ''}>{t(STATUS[project.status].label)}</span>
                  <ChevronDown size={14} className="text-faint -mr-1" aria-hidden />
                </Button>
              )}
              items={(['active', 'done', 'cleaned'] as const).map((status) => ({
                label: t(STATUS[status].label),
                checked: status === project.status,
                onSelect: () => setStatus(status)
              }))}
            />
            <Button icon={FolderOpen} title={project.folder} onClick={() => void attempt(() => api.openProjectFolder(project.id))}>{t('Відкрити папку')}</Button>
            <Button
              icon={Trash2}
              disabled={busy || !hasFiles}
              onClick={() => openModal({ type: 'cleanup', projectIds: [project.id], bulk: false })}
            >{t('Очистити ісходники')}</Button>
            <Menu
              trigger={(toggle, open) => (
                <IconButton icon={Ellipsis} label={t('Інші дії')} aria-haspopup="menu" aria-expanded={open} className="size-8" onClick={toggle} />
              )}
              items={[
                { label: t('Перейменувати'), icon: Pencil, onSelect: () => setEditing(true) },
                { label: t('Дублювати проєкт'), icon: CopyPlus, onSelect: () => void duplicate() },
                {
                  label: t('Видалити проєкт повністю'),
                  icon: Trash2,
                  danger: true,
                  onSelect: () => openModal({ type: 'deleteProject', projectId: project.id })
                }
              ]}
            />
          </div>
        </div>
        <div className="mt-1 flex items-center gap-4">
          <input
            value={note}
            maxLength={500}
            placeholder={t('Нотатка: трек, BPM, ідея ролика')}
            aria-label={t('Нотатка')}
            onChange={(event) => {
              setNote(event.target.value)
              void attempt(() => api.updateProject(project.id, { note: event.target.value }))
            }}
            className="hover:bg-raised focus:bg-raised text-muted focus:text-fg -mx-1.5 h-7 min-w-0 flex-1 rounded-md bg-transparent px-1.5 transition-colors select-text focus:outline-none"
          />
          <p
            className="text-faint shrink-0 text-xs tabular-nums"
            title={t('Створено: {0}\nОновлено: {1}', formatDateTime(project.createdAt), formatDateTime(project.updatedAt))}
          >
            <span className="text-muted">{formatBytes(project.stats.bytes)}</span>, {files(project.stats.files)}{' '}{t('· створено')}{' '}
            {formatDate(project.createdAt)}{' '}{t('· оновлено')}{' '}{formatDate(project.updatedAt)}
          </p>
        </div>
      </div>
    </header>
  )
}

function OptionsSection({ project, busy }: { project: Project; busy: boolean }): ReactNode {
  const [open, setOpen] = useState(false)
  return (
    <section className="border-line bg-card rounded-xl border">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2.5 rounded-xl px-4 py-3 text-left"
      >
        <ChevronRight size={15} className={`text-muted shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} aria-hidden />
        <span className="shrink-0 font-medium">{t('Налаштування завантаження')}</span>
        <span className="text-muted min-w-0 flex-1 truncate text-right text-xs">{!open && describeOptions(project.options)}</span>
      </button>
      {open && (
        <div className="px-4 pt-1 pb-5">
          <OptionsForm
            value={project.options}
            disabled={busy}
            onChange={(patch) => void attempt(() => api.updateOptions(project.id, patch))}
          />
        </div>
      )}
    </section>
  )
}

const COMPACT = 'field h-7 w-auto cursor-pointer py-0 pr-1.5 pl-2 text-xs disabled:opacity-50'

/** Найчастіші налаштування завжди під рукою. Решта лишається в «Налаштуваннях завантаження». */
function QuickOptions({ project, disabled, folders = false }: { project: Project; disabled: boolean; folders?: boolean }): ReactNode {
  const { options } = project
  const change = (patch: Partial<DownloadOptions>): void => void attempt(() => api.updateOptions(project.id, patch))
  const selects: { label: string; value: string; options: { value: string; label: string }[]; patch: (value: string) => Partial<DownloadOptions> }[] = [
    { label: t('Якість скачування'), value: options.quality, options: QUALITIES, patch: (value) => ({ quality: value as Quality }) },
    { label: t('FPS джерела'), value: options.fpsCap, options: FPS_CAPS, patch: (value) => ({ fpsCap: value as FpsCap }) },
    { label: t('Кольори'), value: options.color, options: COLOR_MODES, patch: (value) => ({ color: value as ColorMode }) }
  ]
  const toggles = [
    { label: t('Без звуку'), active: options.noAudio, patch: { noAudio: !options.noAudio } },
    { label: t('Точна порізка'), active: options.precise, patch: { precise: !options.precise } },
    ...(folders ? [{ label: t('Підпапки за машиною'), active: options.carFolders, patch: { carFolders: !options.carFolders } }] : [])
  ]
  const button = (active: boolean): string =>
    `h-6 rounded px-2 text-xs transition-colors disabled:opacity-50 ${active ? 'bg-hover text-fg' : 'text-muted enabled:hover:text-fg'}`
  return (
    <div className="flex flex-wrap items-center gap-2">
      {selects.map(({ label, value, options: list, patch }) => (
        <select
          key={label}
          value={value}
          disabled={disabled}
          aria-label={label}
          title={label}
          className={COMPACT}
          onChange={(event) => {
            change(patch(event.target.value))
            event.target.blur()
          }}
        >
          {list.map((option) => (
            <option key={option.value} value={option.value} className="bg-raised">{translate(option.label)}</option>
          ))}
        </select>
      ))}
      {toggles.map(({ label, active, patch }) => (
        <button key={label} type="button" aria-pressed={active} disabled={disabled} onClick={() => change(patch)} className={`border-line flex items-center gap-1.5 border ${button(active)} h-7`}>
          <span className={`size-1.5 rounded-full ${active ? 'bg-ok' : 'bg-line-strong'}`} aria-hidden />
          {label}
        </button>
      ))}
    </div>
  )
}

function ActionBar({ project, remaining }: { project: Project; remaining: number }): ReactNode {
  const activeProjectId = useStore((s) => s.queue.activeProjectId)
  const issues = project.sources.reduce((sum, s) => sum + parseTimecodes(s.timecodes, s.meta?.durationSec ?? null).issues.length, 0)
  const listed = project.sources.flatMap((s) => s.clips.filter((c) => !c.orphan).map((clip) => ({ clip, hasUrl: Boolean(s.videoId) })))
  const selected = listed.filter(({ clip }) => clip.selected)
  const totalMs = selected.reduce((sum, { clip }) => sum + clip.endMs - clip.startMs, 0)

  const clips = selected.filter(({ hasUrl }) => hasUrl).map(({ clip }) => clip)
  const ready = clips.filter((c) => c.fileName).length
  const missing = clips.length - ready

  // Прогноз рахуємо, лише коли якості вже відомі: за ними ходить картка відео.
  const known = project.sources.every((s) => !s.videoId || s.meta?.streams.length)
  const { data: forecast } = useDownloadForecast(project, missing && known && !remaining ? { kind: 'missing' } : null)
  const warnings = [...new Set(forecast?.sources.flatMap((s) => [...s.warnings, ...(s.error ? [s.error] : [])]) ?? [])]
  const details = (kind: 'missing' | 'all'): void => openModal({ type: 'download', projectId: project.id, scope: { kind } })

  return (
    <div className="border-line shrink-0 border-t px-8 py-2.5">
      <div className="mx-auto max-w-230 space-y-2">
        <QuickOptions project={project} disabled={remaining > 0} />
        {forecast && forecast.clips > 0 && (
          <button type="button" title={t('Доступні якості, обсяг і місце на диску')} onClick={() => details('missing')} className="group flex w-full items-baseline gap-2 text-left text-xs tabular-nums">
            <span className="text-muted group-hover:text-fg shrink-0 transition-colors">
              {forecast.downloadBytes > 0 ? t('Скачати близько {0}', formatBytes(forecast.downloadBytes)) : t('Усе потрібне вже на диску')}
              {forecast.freeBytes !== null && t(', вільно {0}', formatBytes(forecast.freeBytes))}
            </span>
            {!forecast.enough ? <span className="text-bad truncate">{t('Замало місця на диску')}</span> : warnings.length > 0 && <span className="text-warn truncate">{warnings.join('. ')}</span>}
          </button>
        )}
        <div className="flex items-center justify-between gap-4">
          <p className="min-w-0 tabular-nums" aria-live="polite">
            {remaining > 0 ? (
              <>
                {activeProjectId === project.id ? t('Завантажується') : t('Чекає на інший проєкт')}
                <span className="text-muted">{t(', залишилося {0}', clipsCount(remaining))}</span>
              </>
            ) : listed.length ? (
              <>
                {t('Вибрано {0} з {1}', selected.length, listed.length)}
                {selected.length > 0 && <span className="text-muted">{t(', разом {0}', formatTime(totalMs))}</span>}
                {ready > 0 && !missing && <span className="text-muted">{t('. Усе скачано')}</span>}
                {clips.length < selected.length && <span className="text-muted">{t('. Додайте посилання на відео')}</span>}
              </>
            ) : (
              <span className="text-faint">{t('Ще немає відрізків для завантаження')}</span>
            )}
            {issues > 0 && !remaining && <span className="text-bad">{t(', рядків з помилкою: {0}', issues)}</span>}
          </p>
          <div className="flex gap-2">
            {remaining > 0 ? (
              <Button icon={Square} onClick={() => void attempt(() => api.stopDownloads(project.id))}>{t('Зупинити')}</Button>
            ) : (
              <>
                {ready > 0 && <Button icon={RotateCw} onClick={() => details('all')}>{t('Перекачати або змінити якість')}</Button>}
                {(missing > 0 || !ready) && (
                  <Button kind="primary" icon={Download} disabled={!missing} title="Ctrl+Enter" onClick={() => void startDownloads(project, 'missing')}>
                    {t('Скачати обрані ({0})', missing)}
                  </Button>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/** Замінює звичайну панель, поки відкрито «Перегляд і відбір»: до цієї кнопки нічого не качається. */
function ApprovalBar({ project, sourceId, analysis }: { project: Project; sourceId: string; analysis: Analysis }): ReactNode {
  const { count, totalMs, cars } = cutSummary(cutItems(analysis, 'time'))
  return (
    <div className="border-line shrink-0 border-t px-8 py-2.5">
      <div className="mx-auto max-w-230 space-y-2">
        <QuickOptions project={project} disabled={false} folders />
        <div className="flex items-center justify-between gap-4">
          <p className="min-w-0 tabular-nums" aria-live="polite">
            {t('Залишено кліпів: {0}', count)}
            <span className="text-muted">{' · '}{t('Загальна довжина: {0}', formatTime(Math.round(totalMs / 1000) * 1000))}{' · '}{t('Машин: {0}', cars)}</span>
          </p>
          <Button kind="primary" icon={Download} disabled={!count} title="Ctrl+Enter" onClick={() => openModal({ type: 'download', projectId: project.id, scope: { kind: 'cut', sourceId } })}>{t('Затвердити й скачати ({0})', count)}</Button>
        </div>
      </div>
    </div>
  )
}

function TaskBar({ projectId }: { projectId: string }): ReactNode {
  const task = useStore((s) => s.task)
  if (task?.projectId !== projectId) return null
  return (
    <div className="border-line relative shrink-0 border-t px-8 py-2">
      <div className="mx-auto flex max-w-230 items-center justify-between">
        <p className="tabular-nums" aria-live="polite">
          {task.label}
          {task.step && <span className="text-muted">{` · ${task.step}`}</span>}
          {task.percent === null ? '…' : ` (${Math.round(task.percent)}%)`}
        </p>
        <Button kind="ghost" className="h-7" onClick={() => void attempt(() => api.cancelTask())}>{t('Скасувати')}</Button>
      </div>
      <span className="bg-fg absolute bottom-0 left-0 h-px transition-[width] duration-300" style={{ width: `${task.percent ?? 0}%` }} />
    </div>
  )
}

export function ProjectView({ project }: { project: Project }): ReactNode {
  const remaining = useStore((s) => s.queue.remaining[project.id] ?? 0)
  const busy = remaining > 0
  const reviewed = useStore((s) => project.sources.find((source) => source.id === s.reviewing))
  const analysis = useStore((s) => (reviewed?.videoId ? s.analyses[reviewed.videoId] : null))
  const clips = useRef<HTMLDivElement>(null)
  const wasBusy = useRef(busy)
  // Після старту показуємо прогрес: зі списком на 30+ таймкодів кліпи лишаються далеко внизу.
  useEffect(() => {
    // Той, хто дивиться відео далі, має лишитися біля плеєра.
    if (busy && !wasBusy.current && !useStore.getState().player) clips.current?.scrollIntoView({ behavior: 'smooth' })
    wasBusy.current = busy
  }, [busy])
  return (
    <>
      <Header project={project} busy={busy} />
      <div className="min-h-0 flex-1 overflow-y-auto px-5.5 py-5 [scrollbar-gutter:stable_both-edges]">
        <div className="mx-auto max-w-230 space-y-4">
          {project.sources.map((source, index) => (
            <SourceCard key={source.id} project={project} source={source} index={index} total={project.sources.length} locked={busy} />
          ))}
          <Button kind="ghost" icon={Plus} className="-ml-2" onClick={() => void attempt(() => api.addSource(project.id, ''))}>{t('Додати відео')}</Button>
          <OptionsSection project={project} busy={busy} />
          <div ref={clips} className="scroll-mt-4 pt-3 pb-4">
            <ClipList project={project} />
          </div>
          <MontageSection project={project} busy={busy} />
        </div>
      </div>
      <TaskBar projectId={project.id} />
      {reviewed && analysis && !busy ? <ApprovalBar project={project} sourceId={reviewed.id} analysis={analysis} /> : <ActionBar project={project} remaining={remaining} />}
    </>
  )
}
