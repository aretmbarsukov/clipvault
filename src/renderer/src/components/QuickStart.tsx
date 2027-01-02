import { t } from '@shared/i18n'
import { Link2 } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { parseYouTubeId } from '@shared/youtube'
import { quickStart } from '../store'
import { Button } from './ui'

/** Вставлене посилання одразу стає проєктом із відкритим плеєром. */
export function QuickStart({ large }: { large?: boolean }): ReactNode {
  const [url, setUrl] = useState('')
  const [pending, setPending] = useState(false)
  const invalid = url.trim() !== '' && !parseYouTubeId(url)
  const start = async (value: string): Promise<void> => {
    if (pending || !parseYouTubeId(value)) return
    setPending(true)
    if (await quickStart(value)) setUrl('')
    setPending(false)
  }
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        void start(url)
      }}
    >
      <div className="flex gap-2">
        <label className="relative block min-w-0 flex-1">
          <Link2 size={14} className={`text-faint absolute left-2.5 ${large ? 'top-3' : 'top-2.25'}`} aria-hidden />
          <input
            value={url}
            autoFocus={large}
            disabled={pending}
            spellCheck={false}
            placeholder={large ? t('Вставити посилання з YouTube') : t('Посилання з YouTube')}
            aria-label={t('Вставити посилання з YouTube')}
            aria-invalid={invalid}
            onChange={(event) => setUrl(event.target.value)}
            onPaste={(event) => {
              const text = event.clipboardData.getData('text/plain').trim()
              if (!parseYouTubeId(text)) return
              event.preventDefault()
              setUrl(text)
              void start(text)
            }}
            className={`field pl-8 ${large ? 'h-10' : ''}`}
          />
        </label>
        {large && <Button kind="primary" type="submit" className="h-10 px-4" disabled={pending || !url.trim() || invalid}>{t('Дивитися')}</Button>}
      </div>
      {invalid && <p className="text-bad mt-1.5 text-xs">{t('Це не схоже на посилання на відео YouTube')}</p>}
    </form>
  )
}
