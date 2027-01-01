import { t } from '@shared/i18n'
import { Camera, ChevronLeft, ChevronRight, ExternalLink } from 'lucide-react'
import { useRef, useState, type ReactNode } from 'react'
import { clipUrl } from '@shared/media-url'
import { formatTime } from '@shared/timecodes'
import { api } from '../lib/api'
import { attempt, closeModal, openModal, toast, useStore } from '../store'
import { Button, IconButton, Modal } from './ui'

/** Перегляд готових кліпів один за одним, не виходячи з ClipVault. */
export function ClipModal({ projectId, sourceId, clipId }: { projectId: string; sourceId: string; clipId: string }): ReactNode {
  const project = useStore((s) => s.projects.find((p) => p.id === projectId))
  const video = useRef<HTMLVideoElement>(null)
  const [failed, setFailed] = useState(false)
  const ready = project?.sources.flatMap((s) => s.clips.filter((c) => c.fileName).map((clip) => ({ sourceId: s.id, clip }))) ?? []
  const index = ready.findIndex((r) => r.sourceId === sourceId && r.clip.id === clipId)
  const current = ready[index]
  if (!current) return null
  const { clip } = current
  const go = (step: number): void => {
    const next = ready[index + step]
    if (next) openModal({ type: 'clip', projectId, sourceId: next.sourceId, clipId: next.clip.id })
  }
  const saveFrame = (): Promise<boolean> =>
    attempt(async () => {
      const name = await api.saveFrame(projectId, sourceId, clipId, (video.current?.currentTime ?? 0) * 1000)
      toast(t('Кадр збережено: {0}', name))
    })

  return (
    <Modal
      title={`${formatTime(clip.startMs)}–${formatTime(clip.endMs)}${clip.label ? ` ${clip.label}` : ''}`}
      width={900}
      onClose={closeModal}
      footer={
        <>
          <span className="flex flex-1 items-center gap-1">
            <IconButton icon={ChevronLeft} label={t('Попередній кліп')} disabled={index === 0} onClick={() => go(-1)} />
            <span className="text-muted tabular-nums">{t('{0} з {1}', index + 1, ready.length)}</span>
            <IconButton icon={ChevronRight} label={t('Наступний кліп')} disabled={index === ready.length - 1} onClick={() => go(1)} />
          </span>
          <Button icon={Camera} onClick={() => void saveFrame()}>{t('Зберегти кадр')}</Button>
          <Button icon={ExternalLink} onClick={() => void attempt(() => api.openClip(projectId, sourceId, clipId))}>{t('Відкрити у плеєрі')}</Button>
        </>
      }
    >
      {failed ? (
        <p className="text-muted py-16 text-center">{t('Цей формат тут не відтворюється. Відкрийте кліп у плеєрі Windows, VLC або DaVinci.')}</p>
      ) : (
        <video
          ref={video}
          src={clipUrl(projectId, sourceId, clipId, clip.sizeBytes)}
          controls
          autoPlay
          onError={() => setFailed(true)}
          className="max-h-[62vh] w-full rounded-lg bg-black"
        />
      )}
    </Modal>
  )
}
