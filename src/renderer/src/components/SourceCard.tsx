import { t } from '@shared/i18n'
import { ArrowDownNarrowWide, Ellipsis, Film, Flame, ListVideo, LoaderCircle, MoveHorizontal, Music, RefreshCw, X } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { appendLines, chapterLines, sortTimecodes, topMoments } from '@shared/timecode-tools'
import { qualitySummary } from '@shared/media'
import { formatTime, parseTimecodes } from '@shared/timecodes'
import type { MarkMode, Project, Source, VideoMeta } from '@shared/types'
import { parseYouTubeId } from '@shared/youtube'
import { api, ApiError } from '../lib/api'
import { errorText, files, segmentsCount } from '../lib/format'
import { attempt, editTimecodes, openModal, openPlayer, toast, useStore } from '../store'
import { AiPanel } from './ai/AiPanel'
import type { PlayerError } from './player/ErrorPanel'
import { PlayerPanel } from './player/PlayerPanel'
import { TimecodeEditor } from './TimecodeEditor'
import { Button, IconButton, Menu, type MenuItem } from './ui'

function Preview({ source, loading, error, compact }: { source: Source; loading: boolean; error: string | null; compact: boolean }): ReactNode {
  const { meta } = source
  const [broken, setBroken] = useState(false)
  useEffect(() => setBroken(false), [meta?.thumbnail])
  if (!meta && !loading && !error) return null
  const details = meta && [meta.channel, meta.durationSec === null ? null : formatTime(meta.durationSec * 1000), qualitySummary(meta)].filter(Boolean).join(' · ')
  if (compact) {
    return (
      <p className="text-muted mt-2 truncate text-xs tabular-nums select-text" title={meta?.title}>
        {meta ? (
          <>
            <span className="text-fg text-[13px] font-medium">{meta.title}</span>
            {' · '}
            {details}
          </>
        ) : (
          loading && t('Отримуємо дані про відео…')
        )}
      </p>
    )
  }
  return (
    <div className="mt-3 flex items-center gap-3.5">
      <div className="bg-raised text-faint relative flex aspect-video w-32 shrink-0 items-center justify-center overflow-hidden rounded-md">
        {meta?.thumbnail && !broken ? (
          <img src={meta.thumbnail} alt="" onError={() => setBroken(true)} className="size-full object-cover" />
        ) : loading ? (
          <LoaderCircle size={18} className="animate-spin" aria-hidden />
        ) : (
          <Film size={18} strokeWidth={1.5} aria-hidden />
        )}
      </div>
      <div className="min-w-0 flex-1 select-text">
        {meta ? (
          <>
            <p className="line-clamp-2 font-medium">{meta.title}</p>
            <p className="text-muted mt-0.5 truncate text-xs tabular-nums">
              {details}
            </p>
          </>
        ) : (
          loading && <p className="text-muted">{t('Отримуємо дані про відео…')}</p>
        )}
        {error && <p className="text-bad text-xs">{error}</p>}
      </div>
    </div>
  )
}

type Tab = MarkMode | 'ai'
const TABS: { value: Tab; label: 'Плеєр' | 'Текст' | 'AI-розбір' }[] = [
  { value: 'player', label: 'Плеєр' },
  { value: 'text', label: 'Текст' },
  { value: 'ai', label: 'AI-розбір' }
]

export function SourceCard({
  project,
  source,
  index,
  total,
  locked
}: {
  project: Project
  source: Source
  index: number
  total: number
  locked: boolean
}): ReactNode {
  const projectId = project.id
  const [tab, setTab] = useState<Tab>(() => useStore.getState().settings?.markMode ?? 'player')
  const [url, setUrl] = useState(source.url)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<PlayerError | null>(null)
  const request = useRef(0)
  const lastRequested = useRef<string | null>(source.meta?.qualities.length ? source.videoId : null)

  const videoId = parseYouTubeId(url)
  const invalidUrl = url.trim() !== '' && !videoId
  const withFiles = source.clips.filter((c) => c.fileName).length
  const { segments, totalMs } = parseTimecodes(source.timecodes, source.meta?.durationSec ?? null)

  const revision = useStore((s) => s.timecodeRevision[source.id] ?? 0)
  /** Дані про відео могли зберегтися без графіка й розділів, тоді спершу оновлюємо їх. */
  const addFrom = async (pick: (meta: VideoMeta) => string[], missing: string): Promise<void> => {
    let lines = source.meta ? pick(source.meta) : []
    if (!lines.length) {
      await load(true)
      const fresh = useStore.getState().projects.find((p) => p.id === projectId)?.sources.find((s) => s.id === source.id)
      if (!fresh?.meta) return
      lines = pick(fresh.meta)
    }
    if (!lines.length) return toast(missing, 'info')
    if (await editTimecodes(projectId, source, (text) => appendLines(text, lines))) toast(t('Додано відрізків: {0}', lines.length))
  }
  const tools: MenuItem[] = [
    {
      label: t('Додати топ-моменти YouTube'),
      icon: Flame,
      disabled: !source.videoId || loading,
      onSelect: () => void addFrom((meta) => topMoments(meta.heatmap), t('Для цього відео YouTube не показує графік популярних моментів'))
    },
    {
      label: t('Додати розділи відео'),
      icon: ListVideo,
      disabled: !source.videoId || loading,
      onSelect: () => void addFrom((meta) => chapterLines(meta.chapters), t('У цьому відео немає розділів'))
    },
    {
      label: t('Сортувати за часом'),
      icon: ArrowDownNarrowWide,
      disabled: segments.length < 2,
      onSelect: () => void editTimecodes(projectId, source, sortTimecodes)
    },
    {
      label: t('Зсунути або розширити всі…'),
      icon: MoveHorizontal,
      disabled: !segments.length,
      onSelect: () => openModal({ type: 'shift', projectId, sourceId: source.id })
    },
    {
      label: t('Завантажити звук у MP3'),
      icon: Music,
      disabled: !source.videoId,
      onSelect: () => void attempt(() => api.downloadAudio(projectId, source.id))
    }
  ]

  const load = async (fresh = false): Promise<void> => {
    const id = ++request.current
    lastRequested.current = videoId
    setLoading(true)
    setError(null)
    try {
      await api.fetchMeta(projectId, source.id, fresh)
    } catch (reason) {
      if (id === request.current) setError({ message: errorText(reason), code: reason instanceof ApiError ? reason.code : undefined })
    }
    if (id === request.current) setLoading(false)
  }

  const changeUrl = async (value: string): Promise<void> => {
    setUrl(value)
    setError(null)
    setLoading(false)
    request.current++
    if (!(await attempt(() => api.updateSource(projectId, source.id, { url: value })))) return setUrl(source.url)
    // Нове посилання відкриває плеєр саме, якщо зараз не дивляться інше відео.
    const id = parseYouTubeId(value)
    const { player } = useStore.getState()
    if (id && id !== source.videoId && tab === 'player' && (!player || player.sourceId === source.id)) openPlayer(source.id)
  }

  // Щойно посилання стало правильним, прев'ю підтягується само.
  useEffect(() => {
    if (source.videoId && source.videoId === videoId && lastRequested.current !== videoId && !loading) void load()
  })

  // Картку закрили: чекати на yt-dlp більше нікому.
  useEffect(
    () => () => {
      request.current++
      lastRequested.current = null
      void api.cancelMeta(source.id).catch(() => {})
    },
    [source.id]
  )

  const remove = (): void => {
    if (!source.url && !source.timecodes && !withFiles) return void attempt(() => api.removeSource(projectId, source.id))
    openModal({
      type: 'confirm',
      title: t('Прибрати це відео?'),
      body: withFiles
        ? t('Посилання й таймкоди буде видалено, а {0} перемістяться в Кошик.', files(withFiles))
        : t('Посилання й таймкоди буде видалено з проєкту.'),
      actions: [{ label: t('Прибрати'), kind: 'danger', run: () => api.removeSource(projectId, source.id) }]
    })
  }

  return (
    <section aria-label={t('Відео {0}', index + 1)} className="border-line bg-card rounded-xl border p-4">
      <div className="flex items-center gap-2">
        {total > 1 && <span className="text-muted w-5 shrink-0 tabular-nums">{index + 1}</span>}
        <input
          value={url}
          onChange={(event) => void changeUrl(event.target.value)}
          placeholder={t('Посилання на відео YouTube')}
          aria-label={t('Посилання на відео YouTube')}
          aria-invalid={invalidUrl}
          spellCheck={false}
          className="field"
        />
        <Button icon={RefreshCw} disabled={!videoId || loading} onClick={() => void load(true)}>
          {source.meta ? t('Оновити') : t('Прев’ю')}
        </Button>
        {(total > 1 || source.url || source.timecodes) && (
          <IconButton icon={X} label={t('Прибрати відео')} disabled={locked} onClick={remove} />
        )}
      </div>
      {invalidUrl && <p className="text-bad mt-1.5 text-xs">{t('Це не схоже на посилання на відео YouTube')}</p>}
      <Preview source={source} loading={loading} error={error?.message ?? null} compact={tab !== 'text'} />

      <div className="mt-4 mb-1.5 flex items-center gap-2">
        <div role="tablist" aria-label={t('Як відмічати моменти')} className="bg-bg border-line flex rounded-md border p-0.5">
          {TABS.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={tab === value}
              onClick={() => setTab(value)}
              className={`h-6.5 rounded px-3 text-xs transition-colors ${tab === value ? 'bg-hover text-fg' : 'text-muted hover:text-fg'}`}
            >
              {t(label)}
            </button>
          ))}
        </div>
        <span className="text-faint flex-1 truncate text-xs">{tab === 'text' && t('Таймкоди, по одному на рядок')}</span>
        {total > 1 && segments.length > 0 && (
          <span className="text-faint text-xs tabular-nums">
            {segmentsCount(segments.length)}, {formatTime(totalMs)}
          </span>
        )}
        <Menu
          trigger={(toggle, open) => (
            <IconButton icon={Ellipsis} label={t('Інструменти')} aria-haspopup="menu" aria-expanded={open} onClick={toggle} />
          )}
          items={tools}
        />
      </div>
      {tab === 'player' ? (
        <PlayerPanel project={project} source={source} error={error} onRetry={() => void load(true)} />
      ) : tab === 'ai' ? (
        <AiPanel project={project} source={source} />
      ) : (
        <TimecodeEditor
          key={revision}
          initial={source.timecodes}
          durationSec={source.meta?.durationSec ?? null}
          onChange={(timecodes) => void attempt(() => api.updateSource(projectId, source.id, { timecodes }))}
        />
      )}
    </section>
  )
}
