import { t, translate, type TextKey } from '@shared/i18n'
import type { ReactNode } from 'react'
import { BITRATES, EXPORT_FPS, EXPORT_SIZES, type ExportOptions } from '@shared/edl'
import { COLOR_MODES, FPS_CAPS, QUALITIES, tierOf, type DownloadWish, type Quality, type VideoStream } from '@shared/quality'
import { Segments, Select } from './ui'

const QUALITY_HINTS: Record<Quality, TextKey> = {
  '720': 'Найшвидше. Якщо на диску є легка копія 720p, кліпи ріжуться з неї без звернення до YouTube.',
  '1080': 'Досить для горизонтального ролика 1080p. Після обрізки в 9:16 кадр доведеться розтягнути.',
  '1440': 'YouTube стискає 2K слабше за 1080p, тому й ролик 1080p виходить чистішим.',
  '2160': 'Запас для обрізки в 9:16: навіть ролик 1080p матиме справжні пікселі на весь кадр.',
  best: 'Найбільше, що є у джерелі, навіть 8K. Файли можуть бути дуже великі.'
}

/** Перший блок: з чого ріжемо. */
export function DownloadQuality({ value, streams, disabled, onChange }: { value: DownloadWish; streams?: VideoStream[]; disabled?: boolean; onChange: (patch: Partial<DownloadWish>) => void }): ReactNode {
  const has = (quality: Quality): boolean => !streams?.length || quality === 'best' || streams.some((s) => tierOf(s) === Number(quality))
  return (
    <div className="space-y-4">
      <div>
        <Segments
          label={t('Якість скачування')}
          value={value.quality}
          options={QUALITIES.map((q) => (has(q.value) ? q : { ...q, faded: true, title: t('немає у цьому відео') }))}
          disabled={disabled}
          onChange={(quality) => onChange({ quality })}
        />
        <p className="text-faint mt-1.5 text-xs">{t(QUALITY_HINTS[value.quality])}</p>
      </div>
      <div className="grid grid-cols-2 gap-4">
        <Select label={t('FPS джерела')} value={value.fpsCap} options={FPS_CAPS} disabled={disabled} onChange={(fpsCap) => onChange({ fpsCap })} />
        <Select
          label={t('Кольори')}
          value={value.color}
          options={COLOR_MODES}
          disabled={disabled}
          hint={translate(COLOR_MODES.find((c) => c.value === value.color)!.hint)}
          onChange={(color) => onChange({ color })}
        />
      </div>
    </div>
  )
}

const ASPECTS: { value: ExportOptions['aspect']; label: string }[] = [
  { value: '9:16', label: '9:16' },
  { value: '16:9', label: '16:9' }
]
const FITS: { value: ExportOptions['fit']; label: string }[] = [
  { value: 'crop', label: 'Обрізати' },
  { value: 'blur', label: 'Розмитий фон' }
]

/** Другий блок: яким буде готовий ролик. Від якості скачування не залежить. */
export function ExportQuality({ value, mbps, disabled, onChange }: { value: ExportOptions; mbps?: number; disabled?: boolean; onChange: (patch: Partial<ExportOptions>) => void }): ReactNode {
  return (
    <div className="space-y-4">
      <Segments label={t('Якість фінального рендеру')} value={value.size} options={EXPORT_SIZES} disabled={disabled} onChange={(size) => onChange({ size })} />
      <div className="grid grid-cols-[repeat(auto-fit,minmax(12.75rem,1fr))] gap-4">
        <Segments label={t('Кадрів за секунду')} value={value.fps} options={EXPORT_FPS} disabled={disabled} onChange={(fps) => onChange({ fps })} />
        <Segments label={t('Співвідношення')} value={value.aspect} options={ASPECTS} disabled={disabled} onChange={(aspect) => onChange({ aspect })} />
        <Segments label={t('Якщо кадр не збігається')} value={value.fit} options={FITS} disabled={disabled} onChange={(fit) => onChange({ fit })} />
        <Select
          label={t('Бітрейт')}
          value={value.bitrate}
          options={BITRATES}
          disabled={disabled}
          hint={mbps ? t('Зараз {0} Mbps', mbps) : t('18–24 Mbps у 1080p, 30–40 у 1440p, 45–65 у 2160p')}
          onChange={(bitrate) => onChange({ bitrate })}
        />
        {value.bitrate === 'custom' && (
          <label className="block">
            <span className="text-muted mb-1.5 block text-xs">Mbps</span>
            <input
              type="number"
              min={2}
              max={200}
              disabled={disabled}
              defaultValue={value.customMbps}
              onBlur={(event) => {
                const next = Math.min(200, Math.max(2, Number(event.target.value) || value.customMbps))
                event.target.value = String(next)
                if (next !== value.customMbps) onChange({ customMbps: next })
              }}
              className="field tabular-nums disabled:opacity-50"
            />
          </label>
        )}
      </div>
    </div>
  )
}
