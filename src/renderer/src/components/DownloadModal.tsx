import { t } from '@shared/i18n'
import { LoaderCircle, RefreshCw } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import type { DownloadForecast, DownloadScope, SourceForecast } from '@shared/forecast'
import { QUALITIES, type DownloadWish } from '@shared/quality'
import { formatTime } from '@shared/timecodes'
import type { Project } from '@shared/types'
import { api } from '../lib/api'
import { useForecast, type Forecast } from '../lib/forecast'
import { clipsCount, formatBytes } from '../lib/format'
import { approveCut, attempt, closeModal, startDownloads, toast, useStore } from '../store'
import { DownloadQuality } from './Quality'
import { Button, IconButton, Modal, Segments } from './ui'

/** Усе, від чого залежить прогноз: кліпи, вибір і дані про відео. */
const forecastKey = (project: Project, scope: DownloadScope, wish: DownloadWish): string =>
  JSON.stringify([
    scope,
    wish,
    project.options.noAudio,
    project.sources.map((s) => [s.videoId, s.meta?.streams.length, s.clips.filter((c) => !c.orphan).map((c) => [c.id, c.selected, Boolean(c.fileName)])])
  ])

export function useDownloadForecast(project: Project, scope: DownloadScope | null, wish: DownloadWish = project.options, delayMs?: number): Forecast<DownloadForecast> {
  const { quality, fpsCap, color } = wish
  return useForecast(
    scope && forecastKey(project, scope, { quality, fpsCap, color }),
    () => api.previewDownload(project.id, scope!, { wish: { quality, fpsCap, color } }),
    delayMs
  )
}

/** Чого не вистачає і що з цим зробити. */
export function SpaceWarning({ neededBytes, freeBytes, cacheBytes, children, onCleared }: Pick<DownloadForecast, 'neededBytes' | 'freeBytes' | 'cacheBytes'> & { children?: ReactNode; onCleared: () => void }): ReactNode {
  return (
    <div role="alert" className="border-bad/35 bg-bad/5 flex flex-wrap items-center gap-2 rounded-lg border px-3.5 py-2.5">
      <p className="text-bad min-w-60 flex-1 tabular-nums">{t('Замало місця на диску: потрібно близько {0}, вільно {1}', formatBytes(neededBytes), formatBytes(freeBytes ?? 0))}</p>
      {children}
      {cacheBytes > 0 && (
        <Button className="h-7 text-xs" onClick={() => void attempt(() => api.clearConform()).then((ok) => ok && onCleared())}>{t('Очистити кеш вихідників ({0})', formatBytes(cacheBytes))}</Button>
      )}
    </div>
  )
}

function SourceRow({ source, single }: { source: SourceForecast; single: boolean }): ReactNode {
  const local = [source.cached ? t('{0} уже на диску', clipsCount(source.cached)) : null, source.proxied ? t('{0} з легкої копії', clipsCount(source.proxied)) : null].filter(Boolean)
  return (
    <li className="space-y-0.5 px-3.5 py-2.5">
      {!single && <p className="truncate font-medium">{source.title}</p>}
      {source.available.length > 0 && <p className="text-muted tabular-nums">{t('Доступно: {0}', source.available.join(' · '))}</p>}
      {source.choice && (
        <p className="tabular-nums">
          {source.proxied === source.clips ? t('Буде взято з легкої копії, без YouTube') : t('Буде скачано: {0}', source.choice)}
          {local.length > 0 && source.proxied !== source.clips && <span className="text-muted"> ({local.join(', ')})</span>}
        </p>
      )}
      {source.warnings.map((text) => (
        <p key={text} className="text-warn">{text}</p>
      ))}
      {source.error && <p className="text-bad select-text">{source.error}</p>}
    </li>
  )
}

/** Одне вікно для затвердження нарізки, звичайної черги, перекачування й окремого кліпу. */
export function DownloadModal({ projectId, scope: initial }: { projectId: string; scope: DownloadScope }): ReactNode {
  const project = useStore((s) => s.projects.find((p) => p.id === projectId))
  return project ? <DownloadForm project={project} initial={initial} /> : null
}

function DownloadForm({ project, initial }: { project: Project; initial: DownloadScope }): ReactNode {
  const [scope, setScope] = useState(initial)
  // Якість окремого кліпу не змінює налаштувань проєкту.
  const [own, setOwn] = useState<Partial<DownloadWish>>({})
  const single = scope.kind === 'clip'
  const wish: DownloadWish = { quality: project.options.quality, fpsCap: project.options.fpsCap, color: project.options.color, ...(single ? own : {}) }
  const { data, error, loading, reload } = useDownloadForecast(project, scope, wish, 60)
  const change = (patch: Partial<DownloadWish>): void => {
    if (single) setOwn((current) => ({ ...current, ...patch }))
    else void attempt(() => api.updateOptions(project.id, patch))
  }

  const clip = single ? project.sources.find((s) => s.id === scope.sourceId)?.clips.find((c) => c.id === scope.clipId) : undefined
  const selected = project.sources.filter((s) => s.videoId).flatMap((s) => s.clips.filter((c) => c.selected && !c.orphan))
  const ready = scope.kind === 'all' ? selected.filter((c) => c.fileName).length : clip?.fileName ? 1 : 0
  const missing = selected.filter((c) => !c.fileName).length
  const streams = project.sources.filter((s) => data?.sources.some((f) => f.sourceId === s.id)).flatMap((s) => s.meta?.streams ?? [])
  const count = data?.clips ?? 0
  const fits = QUALITIES.find((q) => q.value === data?.fits)

  const start = async (): Promise<void> => {
    if (scope.kind === 'cut') {
      if (await approveCut(project.id, scope.sourceId)) closeModal()
    } else if (scope.kind === 'clip') {
      if (await attempt(() => api.retryClip(project.id, scope.sourceId, scope.clipId, own))) closeModal()
    } else if (await startDownloads(project, scope.kind)) closeModal()
  }
  const title = scope.kind === 'cut' ? t('Затвердити й скачати') : clip ? `${formatTime(clip.startMs)}–${formatTime(clip.endMs)}` : initial.kind === 'all' ? t('Перекачати або змінити якість') : t('Скачати обрані кліпи')
  const action = scope.kind === 'cut' ? t('Затвердити й скачати ({0})', count) : ready ? t('Перекачати ({0})', count) : t('Скачати ({0})', count)

  return (
    <Modal
      title={title}
      width={640}
      onClose={closeModal}
      footer={
        <>
          <Button kind="ghost" onClick={closeModal}>{t('Скасувати')}</Button>
          <Button data-autofocus kind="primary" disabled={!data || !count || !data.enough} onClick={() => void start()}>{action}</Button>
        </>
      }
    >
      <div className="space-y-4">
        {(scope.kind === 'all' || scope.kind === 'missing') && initial.kind === 'all' && missing > 0 && missing < selected.length && (
          <Segments
            label={t('Що скачати')}
            value={scope.kind}
            options={[
              { value: 'missing', label: t('Лише нові ({0})', missing) },
              { value: 'all', label: t('Усі обрані ({0})', selected.length) }
            ]}
            onChange={(kind) => setScope({ kind })}
          />
        )}
        <DownloadQuality value={wish} streams={streams} onChange={change} />
        <section>
          <div className="mb-1.5 flex h-5 items-center justify-between">
            <h3 className="text-muted text-xs">{t('Що справді є в YouTube')}</h3>
            {loading ? (
              <LoaderCircle size={14} className="text-faint mr-1.5 animate-spin" aria-label={t('Дізнаємося доступні якості')} />
            ) : (
              <IconButton icon={RefreshCw} label={t('Запитати YouTube ще раз')} className="size-6" onClick={() => reload(() => api.previewDownload(project.id, scope, { wish, fresh: true }))} />
            )}
          </div>
          {data?.sources.length ? (
            <ul className="border-line divide-line max-h-56 divide-y overflow-y-auto rounded-lg border">
              {data.sources.map((source) => (
                <SourceRow key={source.sourceId} source={source} single={data.sources.length === 1} />
              ))}
            </ul>
          ) : (
            <p className="border-line text-muted rounded-lg border px-3.5 py-2.5">{error ?? (loading ? t('Дізнаємося доступні якості') : t('Немає кліпів для завантаження'))}</p>
          )}
        </section>
        {data && count > 0 && (
          <p className="text-muted tabular-nums" aria-live="polite">
            {data.downloadBytes > 0 ? t('Скачати близько {0}, разом із тимчасовими файлами {1}.', formatBytes(data.downloadBytes), formatBytes(data.neededBytes)) : t('Завантаження не потрібне, усе вже на диску.')}
            {data.freeBytes !== null && ` ${t('Вільно на диску {0}.', formatBytes(data.freeBytes))}`}
          </p>
        )}
        {ready > 0 && <p className="text-muted">{t('Готові файли буде замінено новими: {0}. Якщо щось не вдасться, старі залишаться.', ready)}</p>}
        {data && !data.enough && (
          <SpaceWarning {...data} onCleared={() => { toast(t('Кеш вихідників очищено')); reload() }}>
            {fits && <Button className="h-7 text-xs" onClick={() => change({ quality: fits.value })}>{t('Обрати {0}', fits.label)}</Button>}
          </SpaceWarning>
        )}
      </div>
    </Modal>
  )
}
