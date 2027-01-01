import { Film, LoaderCircle, RefreshCw, X } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { formatTime, parseTimecodes } from '@shared/timecodes'
import type { Source } from '@shared/types'
import { parseYouTubeId } from '@shared/youtube'
import { api } from '../lib/api'
import { errorText, files, segmentsCount } from '../lib/format'
import { attempt, openModal } from '../store'
import { TimecodeEditor } from './TimecodeEditor'
import { Button, IconButton } from './ui'

function Preview({ source, loading, error }: { source: Source; loading: boolean; error: string | null }): ReactNode {
  const { meta } = source
  const [broken, setBroken] = useState(false)
  useEffect(() => setBroken(false), [meta?.thumbnail])
  if (!meta && !loading && !error) return null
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
              {[meta.channel, meta.durationSec === null ? null : formatTime(meta.durationSec * 1000), meta.maxHeight ? `до ${meta.maxHeight}p` : null]
                .filter(Boolean)
                .join(' · ')}
            </p>
          </>
        ) : (
          loading && <p className="text-muted">Отримуємо дані про відео…</p>
        )}
        {error && <p className="text-bad text-xs">{error}</p>}
      </div>
    </div>
  )
}

export function SourceCard({
  projectId,
  source,
  index,
  total,
  locked
}: {
  projectId: string
  source: Source
  index: number
  total: number
  locked: boolean
}): ReactNode {
  const [url, setUrl] = useState(source.url)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const lastRequested = useRef<string | null>(source.meta ? source.videoId : null)

  const videoId = parseYouTubeId(url)
  const invalidUrl = url.trim() !== '' && !videoId
  const withFiles = source.clips.filter((c) => c.fileName).length
  const { segments, totalMs } = parseTimecodes(source.timecodes, source.meta?.durationSec ?? null)

  const load = async (): Promise<void> => {
    lastRequested.current = videoId
    setLoading(true)
    setError(null)
    try {
      await api.fetchMeta(projectId, source.id)
    } catch (reason) {
      setError(errorText(reason))
    }
    setLoading(false)
  }

  const changeUrl = async (value: string): Promise<void> => {
    setUrl(value)
    setError(null)
    if (!(await attempt(() => api.updateSource(projectId, source.id, { url: value })))) return setUrl(source.url)
  }

  // Щойно посилання стало правильним, прев'ю підтягується само.
  useEffect(() => {
    if (source.videoId && source.videoId === videoId && lastRequested.current !== videoId && !loading) void load()
  })

  const remove = (): void => {
    if (!source.url && !source.timecodes && !withFiles) return void attempt(() => api.removeSource(projectId, source.id))
    openModal({
      type: 'confirm',
      title: 'Прибрати це відео?',
      body: withFiles
        ? `Посилання й таймкоди буде видалено, а ${files(withFiles)} перемістяться в Кошик.`
        : 'Посилання й таймкоди буде видалено з проєкту.',
      actions: [{ label: 'Прибрати', kind: 'danger', run: () => api.removeSource(projectId, source.id) }]
    })
  }

  return (
    <section aria-label={`Відео ${index + 1}`} className="border-line bg-card rounded-xl border p-4">
      <div className="flex items-center gap-2">
        {total > 1 && <span className="text-muted w-5 shrink-0 tabular-nums">{index + 1}</span>}
        <input
          value={url}
          onChange={(event) => void changeUrl(event.target.value)}
          placeholder="Посилання на відео YouTube"
          aria-label="Посилання на відео YouTube"
          aria-invalid={invalidUrl}
          spellCheck={false}
          className="field"
        />
        <Button icon={RefreshCw} disabled={!videoId || loading} onClick={() => void load()}>
          {source.meta ? 'Оновити' : 'Прев’ю'}
        </Button>
        {(total > 1 || source.url || source.timecodes) && (
          <IconButton icon={X} label="Прибрати відео" disabled={locked} onClick={remove} />
        )}
      </div>
      {invalidUrl && <p className="text-bad mt-1.5 text-xs">Це не схоже на посилання на відео YouTube</p>}
      <Preview source={source} loading={loading} error={error} />

      <div className="mt-4 mb-1.5 flex items-baseline justify-between gap-3">
        <h3 className="text-muted text-xs">Таймкоди, по одному на рядок</h3>
        {total > 1 && segments.length > 0 && (
          <span className="text-faint text-xs tabular-nums">
            {segmentsCount(segments.length)}, {formatTime(totalMs)}
          </span>
        )}
      </div>
      <TimecodeEditor
        initial={source.timecodes}
        durationSec={source.meta?.durationSec ?? null}
        onChange={(timecodes) => void attempt(() => api.updateSource(projectId, source.id, { timecodes }))}
      />
    </section>
  )
}
