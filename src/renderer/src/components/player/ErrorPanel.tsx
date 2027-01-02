import { t } from '@shared/i18n'
import { Download, RefreshCw, Settings } from 'lucide-react'
import type { ReactNode } from 'react'
import { COOKIES, type ErrorCode, type Project } from '@shared/types'
import { api } from '../../lib/api'
import { attempt, openModal } from '../../store'
import { Command, installCommand } from '../Environment'
import { Button, Select } from '../ui'

export interface PlayerError {
  message: string
  code: ErrorCode | undefined
}

/** Причина словами та те, що з нею можна зробити просто звідси. */
export function ErrorPanel({
  project,
  error,
  onRetry,
  onCopy
}: {
  project: Project
  error: PlayerError
  onRetry: () => void
  /** Завантажити копію на диск, якщо прямого потоку немає. */
  onCopy?: () => void
}): ReactNode {
  const { code, message } = error
  return (
    <div role="alert" className="mx-auto max-w-110 px-4 text-center">
      <p className="select-text">{message}</p>
      {code === 'auth' && (
        <>
          <p className="text-muted mt-1">{t('Спробуйте ввімкнути cookies з браузера, у якому ви ввійшли в YouTube. Найнадійніше з Firefox.')}</p>
          <div className="mx-auto mt-3 w-52 text-left">
            <Select
              label={t('Cookies з браузера')}
              value={project.options.cookies}
              options={COOKIES}
              onChange={(cookies) => void attempt(() => api.updateOptions(project.id, { cookies })).then((ok) => ok && cookies !== 'none' && onRetry())}
            />
          </div>
        </>
      )}
      {(code === 'ytdlp' || code === 'deno') && (
        <div className="mx-auto mt-3 w-80 text-left">
          <Command text={installCommand(code === 'deno' ? 'deno' : 'ytDlp')} />
        </div>
      )}
      <div className="mt-4 flex flex-wrap justify-center gap-2">
        <Button icon={RefreshCw} onClick={onRetry}>{code === 'network' ? t('Оновити потік') : t('Спробувати ще раз')}</Button>
        {(code === 'auth' || code === 'ytdlp' || code === 'deno') && (
          <Button icon={Settings} onClick={() => openModal({ type: 'settings' })}>{t('Налаштування')}</Button>
        )}
        {(code === 'format' || code === 'network') && onCopy && <Button icon={Download} onClick={onCopy}>{t('Завантажити копію для перегляду')}</Button>}
      </div>
    </div>
  )
}
