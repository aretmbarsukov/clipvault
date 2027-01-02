import { t, translate } from '@shared/i18n'
import type { ReactNode } from 'react'
import { COOKIES, FRAMES, QUALITIES, type DownloadOptions } from '@shared/types'
import { Select, Toggle } from './ui'

export function describeOptions(options: DownloadOptions): string {
  return [
    translate(QUALITIES.find((q) => q.value === options.quality)?.label ?? ''),
    options.frame === 'original' ? null : '9:16',
    options.preferSdr ? 'SDR' : options.keepHdr ? t('оригінал HDR') : null,
    options.precise ? t('точна порізка') : t('порізка по ключових кадрах'),
    options.h264 ? 'H.264 8-bit' : null,
    options.noAudio ? t('без звуку') : null,
    options.carFolders ? t('підпапки за машиною') : null,
    options.cookies === 'none' ? null : `cookies: ${COOKIES.find((c) => c.value === options.cookies)?.label}`
  ]
    .filter(Boolean)
    .join(' · ')
}

/** Той самий набір полів для проєкту і для значень за замовчуванням. */
export function OptionsForm({
  value,
  disabled,
  onChange
}: {
  value: DownloadOptions
  disabled?: boolean
  onChange: (patch: Partial<DownloadOptions>) => void
}): ReactNode {
  return (
    <div className="space-y-5">
      <div className="grid grid-cols-[repeat(auto-fit,minmax(160px,1fr))] gap-4">
        <Select label={t('Якість')} value={value.quality} options={QUALITIES} disabled={disabled} onChange={(quality) => onChange({ quality })} />
        <Select label={t('Формат кадру')} value={value.frame} options={FRAMES} disabled={disabled} onChange={(frame) => onChange({ frame })} />
        <Select label={t('Cookies з браузера')} value={value.cookies} options={COOKIES} disabled={disabled} onChange={(cookies) => onChange({ cookies })} />
        <label className="block">
          <span className="text-muted mb-1.5 block text-xs">{t('Пауза між кліпами, с')}</span>
          <input
            type="number"
            min={0}
            max={120}
            disabled={disabled}
            value={value.pauseSec}
            onChange={(event) => onChange({ pauseSec: Math.min(120, Math.max(0, Number(event.target.value) || 0)) })}
            className="field tabular-nums disabled:opacity-50"
          />
        </label>
      </div>
      {(value.cookies === 'chrome' || value.cookies === 'edge') && (
        <p className="text-muted text-xs">{t('На Windows Chrome та Edge часто не дають прочитати cookies. Якщо з’явиться помилка, увійдіть у YouTube через Firefox і оберіть його.')}</p>
      )}
      <div className="grid grid-cols-2 gap-x-6 gap-y-4">
        <Toggle
          label={t('Пріоритет SDR')}
          hint={t('Рекомендовано для Windows, CapCut і TikTok. Якщо SDR-версії немає, HDR буде переведено в SDR.')}
          checked={value.preferSdr}
          disabled={disabled}
          onChange={(preferSdr) => onChange({ preferSdr })}
        />
        {!value.preferSdr && (
          <Toggle
            label={t('Залишити оригінал HDR (для DaVinci)')}
            hint={t('HDR-кліпи не перекодовуються, тому ріжуться по ключових кадрах. Медіапрогравач Windows їх може не відкрити.')}
            checked={value.keepHdr}
            disabled={disabled}
            onChange={(keepHdr) => onChange({ keepHdr })}
          />
        )}
        <Toggle
          label={t('Точна порізка по секундах')}
          hint={t('Ріже з точністю до кадру й перекодовує. Без цього швидше, але початок може зсунутися на кілька секунд.')}
          checked={value.precise}
          disabled={disabled}
          onChange={(precise) => onChange({ precise })}
        />
        <Toggle
          label={t('Сумісний H.264 8-bit')}
          hint={t('Трохи довше, зате відкривається всюди й плавно йде в CapCut і DaVinci. 4K з YouTube інакше приходить у VP9 або AV1.')}
          checked={value.h264}
          disabled={disabled}
          onChange={(h264) => onChange({ h264 })}
        />
        <Toggle
          label={t('Без звуку')}
          hint={t('Лише відео: швидше й менше місця, якщо музика буде своя.')}
          checked={value.noAudio}
          disabled={disabled}
          onChange={(noAudio) => onChange({ noAudio })}
        />
        <Toggle
          label={t('Підпапки за машиною')}
          hint={t('Після AI-розбору кожен кліп лягає в папку своєї моделі, наприклад BMW M3 G80.')}
          checked={value.carFolders}
          disabled={disabled}
          onChange={(carFolders) => onChange({ carFolders })}
        />
      </div>
    </div>
  )
}
