import { t } from '@shared/i18n'
import { Plus, Scissors, Search, Settings } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import type { Project } from '@shared/types'
import { api } from '../lib/api'
import { allClips, clipsCount, formatBytes, STATUS } from '../lib/format'
import { attempt, openModal, selectProject, useStore } from '../store'
import { QuickStart } from './QuickStart'
import { Button } from './ui'

function ProjectRow({ project, active, busy }: { project: Project; active: boolean; busy: boolean }): ReactNode {
  const clips = allClips(project).length
  return (
    <button
      type="button"
      aria-current={active || undefined}
      onClick={() => selectProject(project.id)}
      className={`flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors ${active ? 'bg-hover' : 'hover:bg-raised'}`}
    >
      <span
        title={busy ? t('Завантажується') : t(STATUS[project.status].label)}
        className={`mt-1.75 size-1.5 shrink-0 rounded-full ${busy ? 'bg-fg animate-pulse' : STATUS[project.status].dot}`}
      />
      <span className="min-w-0 flex-1">
        <span className={`block truncate ${active ? 'font-medium' : ''}`}>{project.name}</span>
        <span className="text-faint flex justify-between gap-2 text-xs tabular-nums">
          <span>{busy ? t('Завантажується') : clipsCount(clips)}</span>
          <span>{formatBytes(project.stats.bytes)}</span>
        </span>
      </span>
    </button>
  )
}

export function Sidebar(): ReactNode {
  const projects = useStore((s) => s.projects)
  const selectedId = useStore((s) => s.selectedId)
  const queue = useStore((s) => s.queue)
  const update = useStore((s) => s.update)
  const rootDir = useStore((s) => s.settings?.rootDir)
  const [query, setQuery] = useState('')
  const [free, setFree] = useState<number | null>(null)

  const used = projects.reduce((sum, p) => sum + p.stats.bytes, 0)
  const finished = projects.filter((p) => p.status === 'done' && allClips(p).some((c) => c.fileName))
  useEffect(() => {
    void api.getDiskInfo().then((info) => setFree(info.freeBytes), () => setFree(null))
  }, [used, rootDir])

  const needle = query.trim().toLocaleLowerCase()
  const visible = projects.filter((p) => `${p.name} ${p.note}`.toLocaleLowerCase().includes(needle))

  return (
    <aside className="border-line flex w-66 shrink-0 flex-col border-r">
      <div className="drag flex h-12 shrink-0 items-center gap-2.5 px-4">
        <span className="bg-fg text-bg flex size-6 items-center justify-center rounded-md">
          <Scissors size={14} strokeWidth={2} aria-hidden />
        </span>
        <span className="text-sm font-semibold">ClipVault</span>
      </div>

      <div className="space-y-2 px-3 pt-1 pb-3">
        <Button icon={Plus} className="w-full" title="Ctrl+N" onClick={() => openModal({ type: 'newProject' })}>{t('Новий проєкт')}</Button>
        {projects.length > 0 && <QuickStart />}
        <label className="relative block">
          <Search size={14} className="text-faint absolute top-2.25 left-2.5" aria-hidden />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('Пошук')}
            aria-label={t('Пошук по проєктах')}
            className="field pl-8"
          />
        </label>
      </div>

      <nav aria-label={t('Проєкти')} className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-3 pb-3">
        {visible.map((project) => (
          <ProjectRow
            key={project.id}
            project={project}
            active={project.id === selectedId}
            busy={Boolean(queue.remaining[project.id])}
          />
        ))}
        {!visible.length && (
          <p className="text-faint px-2.5 py-2">{projects.length ? t('Нічого не знайдено') : t('Проєктів ще немає')}</p>
        )}
      </nav>

      {update?.status === 'ready' && (
        <div className="border-line bg-card mx-3 mb-3 rounded-lg border p-3">
          <p>{t('Готова версія {0}', update.newVersion)}</p>
          <p className="text-faint mt-0.5 text-xs">{t('Встановиться сама, коли закриєте ClipVault.')}</p>
          <Button className="mt-2.5 w-full" onClick={() => void attempt(() => api.installUpdate())}>{t('Перезапустити й оновити')}</Button>
        </div>
      )}

      <div className="border-line border-t p-3">
        <div className="px-2.5 pb-2">
          <p className="flex justify-between tabular-nums">
            <span className="text-muted">{t('Зайнято на диску')}</span>
            <span>{formatBytes(used)}</span>
          </p>
          {free !== null && (
            <p className="text-faint flex justify-between text-xs tabular-nums">
              <span>{t('Вільно')}</span>
              <span>{formatBytes(free)}</span>
            </p>
          )}
          {finished.length > 0 && (
            <button
              type="button"
              className="text-muted hover:text-fg mt-1.5 text-xs underline decoration-line-strong underline-offset-3 transition-colors"
              onClick={() => openModal({ type: 'cleanup', projectIds: finished.map((p) => p.id), bulk: true })}
            >{t('Очистити всі завершені')}</button>
          )}
        </div>
        <Button kind="ghost" icon={Settings} className="w-full justify-start px-2.5" onClick={() => openModal({ type: 'settings' })}>{t('Налаштування')}</Button>
      </div>
    </aside>
  )
}
