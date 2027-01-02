import { t } from '@shared/i18n'
import { Check, CircleHelp, Layers, Plus, RotateCcw, Tag, ThumbsDown, ThumbsUp, Volume2, VolumeX } from 'lucide-react'
import { memo, type ReactNode } from 'react'
import { keyframeUrl, type Mark, type Shot } from '@shared/ai'
import type { SoundBadge } from '@shared/cut'
import { formatTime } from '@shared/timecodes'
import { formatSeconds } from '../../lib/format'
import { IconButton } from '../ui'
import { REASON_LABELS, SOUNDS, TYPES } from './labels'

/** Сталі функції, які знаходять кадр за id: інакше кожна зміна перемальовувала б сотні карток. */
export interface CardActions {
  play: (id: string) => void
  top: (id: string) => void
  drop: (id: string) => void
  restore: (id: string) => void
  car: (id: string) => void
  add?: (id: string) => void
}

const soundDetails = (shot: Shot): string =>
  shot.isSilent
    ? t('без звуку')
    : [
        t('гучність {0} dB, пік {1} dB', shot.loudnessDb, shot.peakDb),
        shot.lowBandRatio === null ? null : t('низи мотора {0}%', Math.round(shot.lowBandRatio * 100))
      ].filter(Boolean).join(', ')

/** Середній кадр сцени: на краях частіше трапляються склейки. */
export const posterUrl = (videoId: string, shot: Shot): string | undefined =>
  shot.keyframes > 0 ? keyframeUrl(videoId, shot.id, Math.floor((shot.keyframes - 1) / 2)) : undefined

const BADGE = 'flex items-center gap-1 rounded px-1.5 text-[11px]'

export const ClipCard = memo(function ClipCard({
  id,
  videoId,
  best,
  count,
  startMs,
  endMs,
  title,
  mark,
  sound,
  doubt,
  manual,
  rejected = false,
  active = false,
  actions
}: {
  id: string
  videoId: string
  best: Shot
  /** Скільки сцен об'єднано в цей відрізок. */
  count: number
  startMs: number
  endMs: number
  title: string
  mark: Mark | null
  sound: SoundBadge | null
  doubt: boolean
  manual: boolean
  /** Кадр не потрапляє в нарізку: замість «Погано» пропонуємо повернути. */
  rejected?: boolean
  active?: boolean
  actions: CardActions
}): ReactNode {
  const { verdict } = best
  const dropped = mark?.kind === 'dropped'
  const top = mark?.kind === 'top'
  const note = dropped
    ? [t('Викинуто'), mark.reason && t(REASON_LABELS[mark.reason]).toLowerCase()].filter(Boolean).join(': ')
    : verdict
      ? [t(TYPES[verdict.shotType]), verdict.shortNote].filter(Boolean).join(' · ')
      : t('ШІ не дав відповіді')
  return (
    <li data-moment={id} className={`bg-bg scroll-mt-[calc(26vh+11rem)] scroll-mb-3 rounded-lg border transition-colors ${active ? 'border-fg' : 'border-line'}`}>
      <button type="button" aria-current={active || undefined} onClick={() => actions.play(id)} title={[soundDetails(best), t('рух {0}', best.motionScore)].join(' · ')} className={`block w-full text-left ${dropped ? 'opacity-45' : ''}`}>
        <span className="bg-raised relative block aspect-video overflow-hidden rounded-t-lg">
          {best.keyframes > 0 && <img src={posterUrl(videoId, best)} alt="" loading="lazy" className="size-full object-contain" />}
          <span className="absolute bottom-1.5 left-1.5 rounded bg-black/75 px-1.5 text-[11px] tabular-nums">
            {formatTime(Math.floor(startMs / 1000) * 1000)}{' · '}{t('{0} с', formatSeconds((endMs - startMs) / 1000))}
          </span>
          <span className="absolute top-1.5 left-1.5 flex gap-1">
            {sound && (
              <span className={`${BADGE} ${sound === 'exhaust' ? 'bg-warn font-medium text-black' : 'bg-black/75'}`}>
                {sound === 'quiet' ? <VolumeX size={11} aria-hidden /> : <Volume2 size={11} aria-hidden />}
                {t(SOUNDS[sound])}
              </span>
            )}
            {count > 1 && (
              <span className={`${BADGE} bg-black/75 tabular-nums`}>
                <Layers size={11} aria-hidden />
                {count}
              </span>
            )}
          </span>
          {verdict && (
            <span title={t('Hype {0}/10', verdict.hypeScore)} className={`absolute right-1.5 bottom-1.5 rounded px-1.5 text-[11px] font-semibold tabular-nums ${verdict.hypeScore >= 7 ? 'bg-fg text-bg' : 'bg-black/75'}`}>{verdict.hypeScore}</span>
          )}
        </span>
        <span className="block px-2.5 pt-2">
          <span className="flex items-center gap-1.5">
            <span className="truncate font-medium">{title}</span>
            {manual && <Tag size={12} className="text-muted shrink-0" aria-label={t('Машину вибрано вручну')} />}
          </span>
          <span className="text-faint mt-0.5 flex items-center gap-1.5 text-xs">
            {doubt ? (
              <CircleHelp size={12} className="text-warn shrink-0" aria-label={t('варто глянути')} />
            ) : (
              (mark?.kind === 'kept' || best.review === 'confirmed') && <Check size={12} className="text-ok shrink-0" aria-label={t('підтверджено')} />
            )}
            <span className="truncate">{note}</span>
          </span>
        </span>
      </button>
      <span className="flex px-1 pt-0.5 pb-1">
        <IconButton icon={ThumbsUp} label={t('Топ')} aria-pressed={top} className={top ? 'text-ok' : ''} onClick={() => actions.top(id)} />
        {dropped || rejected ? (
          <IconButton icon={RotateCcw} label={t('Повернути')} onClick={() => actions.restore(id)} />
        ) : (
          <IconButton icon={ThumbsDown} label={t('Погано')} onClick={() => actions.drop(id)} />
        )}
        <IconButton icon={Tag} label={t('Змінити машину')} onClick={() => actions.car(id)} />
        {actions.add && !dropped && !rejected && <IconButton icon={Plus} label={t('Додати в нарізку')} className="ml-auto" onClick={() => actions.add!(id)} />}
      </span>
    </li>
  )
})
