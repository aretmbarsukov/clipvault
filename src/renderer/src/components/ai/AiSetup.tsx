import { t } from '@shared/i18n'
import { ChevronRight, ClipboardPaste, ExternalLink, LoaderCircle, Trash2 } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import type { AiProvider, AiStatus } from '@shared/ai'
import { api } from '../../lib/api'
import { errorText } from '../../lib/format'
import { attempt, toast, useStore } from '../../store'
import { Button, IconButton, Select } from '../ui'

export const providerName = (provider: AiProvider): string => ({ gemini: 'Google Gemini', openrouter: 'OpenRouter', custom: t('Свій сервіс') })[provider]

const setStatus = (ai: AiStatus): void => useStore.setState({ ai })

/** Підключення одного сервісу. Ключ із буфера читає main, тож у вікно він не потрапляє. */
function useConnect(provider: AiProvider, extra: { baseUrl: string; model: string }, onDone: () => void) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const connect = async (key: string | null): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      setStatus(await api.connectAi({ provider, key, ...extra }))
      toast(t('Ключ підключено'))
      onDone()
    } catch (reason) {
      setError(errorText(reason))
    }
    setBusy(false)
  }
  return { busy, error, connect }
}

function KeyField({ provider, extra, onDone }: { provider: AiProvider; extra: { baseUrl: string; model: string }; onDone: () => void }): ReactNode {
  const [key, setKey] = useState('')
  const { busy, error, connect } = useConnect(provider, extra, onDone)
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        if (key.trim()) void connect(key)
      }}
    >
      <div className="flex gap-2">
        <input
          type="password"
          value={key}
          disabled={busy}
          autoComplete="off"
          spellCheck={false}
          placeholder={t('Вставте ключ сюди')}
          aria-label={t('API-ключ')}
          onChange={(event) => setKey(event.target.value)}
          className="field min-w-0 flex-1"
        />
        {key.trim() ? (
          <Button kind="primary" type="submit" disabled={busy}>{t('Підключити')}</Button>
        ) : (
          <Button icon={ClipboardPaste} disabled={busy} onClick={() => void connect(null)}>{t('Вставити з буфера')}</Button>
        )}
      </div>
      {busy && (
        <p aria-live="polite" className="text-muted mt-2 flex items-center gap-2 text-xs">
          <LoaderCircle size={13} className="animate-spin" aria-hidden />
          {t('Перевіряємо ключ і вибираємо модель…')}
        </p>
      )}
      {error && <p role="alert" className="text-bad mt-2 text-xs select-text">{error}</p>}
    </form>
  )
}

/** Підказка з'являється, коли користувач повертається з браузера із ключем у буфері. */
function ClipboardHint({ onDone }: { onDone: () => void }): ReactNode {
  const [found, setFound] = useState(false)
  const { busy, connect } = useConnect('gemini', { baseUrl: '', model: '' }, onDone)
  useEffect(() => {
    const look = (): void => void api.clipboardHasKey('gemini').then(setFound, () => setFound(false))
    look()
    window.addEventListener('focus', look)
    return () => window.removeEventListener('focus', look)
  }, [])
  if (!found) return null
  return (
    <div className="border-ok/30 bg-ok/10 mt-3 flex items-center justify-between gap-3 rounded-md border px-3 py-2">
      <span>{t('Знайдено ключ у буфері. Підставити?')}</span>
      <Button
        kind="primary"
        className="h-7"
        disabled={busy}
        onClick={() => void connect(null).then(() => setFound(false))}
      >
        {t('Підставити')}
      </Button>
    </div>
  )
}

function Advanced({ onDone }: { onDone: () => void }): ReactNode {
  const [open, setOpen] = useState(false)
  const [provider, setProvider] = useState<'openrouter' | 'custom'>('openrouter')
  const [baseUrl, setBaseUrl] = useState('')
  const [model, setModel] = useState('')
  const ai = useStore((s) => s.ai)
  const options = ai.accounts.map((a) => ({ value: a.provider, label: providerName(a.provider) }))
  const save = (roles: { main: AiProvider | null; second: AiProvider | null }): void => void attempt(async () => setStatus(await api.setAiRoles(roles)))
  return (
    <div>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="text-muted hover:text-fg flex items-center gap-1.5 text-xs transition-colors">
        <ChevronRight size={13} className={`transition-transform ${open ? 'rotate-90' : ''}`} aria-hidden />
        {t('Розширені налаштування')}
      </button>
      {open && (
        <div className="mt-3 space-y-4">
          {ai.accounts.length > 1 && (
            <div className="grid grid-cols-2 gap-4">
              <Select label={t('Основний сервіс')} value={ai.main!} options={options} onChange={(main) => save({ main, second: ai.second })} />
              <Select
                label={t('Хто робить другу перевірку')}
                value={ai.second ?? ai.main!}
                options={options}
                onChange={(second) => save({ main: ai.main, second })}
              />
            </div>
          )}
          <div className="grid grid-cols-2 gap-4">
            <Select
              label={t('Додатковий сервіс')}
              value={provider}
              options={[
                { value: 'openrouter', label: 'OpenRouter' },
                { value: 'custom', label: t('Сумісний з OpenAI') }
              ]}
              onChange={setProvider}
            />
            <label className="block">
              <span className="text-muted mb-1.5 block text-xs">{t('Модель, необов’язково')}</span>
              <input value={model} spellCheck={false} placeholder={t('вибереться сама')} onChange={(event) => setModel(event.target.value)} className="field" />
            </label>
          </div>
          {provider === 'custom' && (
            <label className="block">
              <span className="text-muted mb-1.5 block text-xs">{t('Адреса сервісу')}</span>
              <input value={baseUrl} spellCheck={false} placeholder="https://api.example.com/v1" onChange={(event) => setBaseUrl(event.target.value)} className="field" />
            </label>
          )}
          <KeyField key={provider} provider={provider} extra={{ baseUrl, model }} onDone={onDone} />
          {provider === 'openrouter' && (
            <Button kind="ghost" icon={ExternalLink} className="-ml-2 h-7 text-xs" onClick={() => void attempt(() => api.openKeyPage('openrouter'))}>{t('Відкрити сторінку ключів OpenRouter')}</Button>
          )}
        </div>
      )}
    </div>
  )
}

/** Майстер на одну хвилину. Жодного технічного рішення: модель вибирається сама. */
export function AiWizard({ onDone }: { onDone: () => void }): ReactNode {
  return (
    <div className="border-line rounded-lg border p-5">
      <h3 className="text-[15px] font-semibold">{t('Підключіть безкоштовний ШІ від Google')}</h3>
      <p className="text-muted mt-1">{t('Потрібен один ключ, це близько хвилини. Картка не потрібна.')}</p>
      <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-3">
        <Button kind="primary" icon={ExternalLink} onClick={() => void attempt(() => api.openKeyPage('gemini'))}>{t('Отримати безкоштовний ключ')}</Button>
        <ol className="text-muted list-inside list-decimal text-xs leading-5">
          <li>{t('Залогінься через Google')}</li>
          <li>{t('Натисни Create API key')}</li>
          <li>{t('Скопіюй і встав сюди')}</li>
        </ol>
      </div>
      <div className="mt-4">
        <KeyField provider="gemini" extra={{ baseUrl: '', model: '' }} onDone={onDone} />
        <ClipboardHint onDone={onDone} />
      </div>
      <p className="text-faint mt-3 mb-4 text-xs">{t('Ключ шифрується Windows і лишається на цьому комп’ютері.')}</p>
      <Advanced onDone={onDone} />
    </div>
  )
}

/** Підключені сервіси, коли ключ уже є. */
export function AiAccountsPanel({ onDone }: { onDone: () => void }): ReactNode {
  const accounts = useStore((s) => s.ai.accounts)
  const hasGemini = accounts.some((a) => a.provider === 'gemini')
  return (
    <div className="border-line space-y-4 rounded-lg border p-4">
      <ul className="space-y-1">
        {accounts.map(({ provider, models, baseUrl }) => (
          <li key={provider} className="flex items-center gap-2.5">
            <span className="bg-ok size-1.5 shrink-0 rounded-full" aria-hidden />
            <span className="shrink-0">{providerName(provider)}</span>
            <span className="text-faint min-w-0 flex-1 truncate text-xs" title={models.join('\n')}>{[baseUrl, models[0]].filter(Boolean).join(' · ')}</span>
            <IconButton icon={Trash2} label={t('Видалити ключ')} onClick={() => void attempt(async () => setStatus(await api.disconnectAi(provider)), t('Ключ видалено'))} />
          </li>
        ))}
      </ul>
      {hasGemini ? (
        <details>
          <summary className="text-muted hover:text-fg cursor-pointer text-xs">{t('Замінити ключ Google')}</summary>
          <div className="mt-3">
            <KeyField provider="gemini" extra={{ baseUrl: '', model: '' }} onDone={onDone} />
          </div>
        </details>
      ) : (
        <div>
          <p className="text-muted mb-2 text-xs">{t('Ключ Google Gemini')}</p>
          <KeyField provider="gemini" extra={{ baseUrl: '', model: '' }} onDone={onDone} />
        </div>
      )}
      <Advanced onDone={onDone} />
    </div>
  )
}
