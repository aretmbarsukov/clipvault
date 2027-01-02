import { t } from '@shared/i18n'
import { Undo2, X } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { REASONS, type Reason } from '@shared/ai'
import { api } from '../../lib/api'
import { usePlayerKeys } from '../../lib/keys'
import { attempt } from '../../store'
import { IconButton } from '../ui'
import { REASON_LABELS } from './labels'

const VISIBLE_MS = 8000

/** Коротке питання після викидання. Кадр уже викинуто, відповідь лише вчить ШІ. */
export function WhyPanel({ videoId, shotIds, onUndo, onClose }: { videoId: string; shotIds: number[]; onUndo: () => void; onClose: () => void }): ReactNode {
  const [hovered, setHovered] = useState(false)
  useEffect(() => {
    if (hovered) return
    const timer = setTimeout(onClose, VISIBLE_MS)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hovered, shotIds])
  const answer = (reason: Reason): void => {
    onClose()
    void attempt(() => api.markShots(videoId, shotIds, { kind: 'dropped', reason }))
  }
  usePlayerKeys(() => Object.fromEntries(REASONS.map((reason, i) => [`Digit${i + 1}`, () => answer(reason)])))
  return (
    <div
      role="group"
      aria-label={t('Чому викинуто?')}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      className="border-line-strong bg-raised fixed bottom-30 left-[calc(50%+8.25rem)] z-30 flex w-max max-w-[calc(100vw-18rem)] -translate-x-1/2 flex-wrap items-center gap-1 rounded-lg border p-1.5 shadow-xl shadow-black/50"
    >
      <span className="px-1.5 font-medium">{t('Чому?')}</span>
      {REASONS.map((reason, i) => (
        <button key={reason} type="button" onClick={() => answer(reason)} className="hover:bg-hover border-line flex h-7 items-center gap-1.5 rounded-md border px-2 text-xs transition-colors">
          <span className="text-faint tabular-nums" aria-hidden>{i + 1}</span>
          {t(REASON_LABELS[reason])}
        </button>
      ))}
      <IconButton icon={Undo2} label={t('Скасувати (Ctrl+Z)')} onClick={onUndo} />
      <IconButton icon={X} label={t('Закрити')} onClick={onClose} />
    </div>
  )
}
