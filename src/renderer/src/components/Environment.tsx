import { t } from '@shared/i18n'
import { RefreshCw } from 'lucide-react'
import type { ReactNode } from 'react'
import type { ToolStatus } from '@shared/types'
import { checkEnvironment, useStore } from '../store'
import { Button, CopyButton } from './ui'

const TOOLS = [
  { key: 'ytDlp', name: 'yt-dlp', purpose: 'завантажує відео з YouTube', install: 'winget install yt-dlp' },
  { key: 'ffmpeg', name: 'ffmpeg', purpose: 'ріже й перекодовує кліпи', install: 'winget install Gyan.FFmpeg' },
  { key: 'deno', name: 'deno', purpose: 'потрібен yt-dlp для роботи з YouTube', install: 'winget install DenoLand.Deno' }
] as const

const isOld = (version: string | null): boolean => {
  const match = /^(\d{4})\.(\d{2})\.(\d{2})/.exec(version ?? '')
  return match !== null && Date.now() - Date.UTC(+match[1]!, +match[2]! - 1, +match[3]!) > 60 * 86_400_000
}

export const installCommand = (tool: 'ytDlp' | 'deno'): string => TOOLS.find(({ key }) => key === tool)!.install

export function Command({ text }: { text: string }): ReactNode {
  return (
    <div className="bg-bg border-line mt-2 flex items-center justify-between gap-2 rounded-md border py-1 pr-1 pl-2.5">
      <code className="font-mono text-xs select-text">{text}</code>
      <CopyButton text={text} />
    </div>
  )
}

export function EnvironmentList(): ReactNode {
  const environment = useStore((s) => s.environment)
  const checking = useStore((s) => s.checking)
  return (
    <div>
      <ul className="border-line divide-line divide-y rounded-lg border">
        {TOOLS.map(({ key, name, purpose, install }) => {
          const status: ToolStatus | undefined = environment?.[key]
          return (
            <li key={key} className="px-3.5 py-2.5">
              <div className="flex items-center gap-2.5">
                <span
                  aria-hidden
                  className={`size-1.5 shrink-0 rounded-full ${!status ? 'bg-line-strong' : status.ok ? 'bg-ok' : 'bg-bad'}`}
                />
                <span className="font-medium">{name}</span>
                <span className="text-faint min-w-0 flex-1 truncate text-xs">{t(purpose)}</span>
                <span className={`max-w-44 truncate text-xs ${status && !status.ok ? 'text-bad' : 'text-muted'}`} title={status?.version ?? undefined}>
                  {!status ? t('Перевіряється…') : status.ok ? status.version : status.detail}
                </span>
              </div>
              {status && !status.ok && <Command text={install} />}
              {key === 'ytDlp' && status?.ok && isOld(status.version) && (
                <>
                  <p className="text-muted mt-1.5 text-xs">{t('Версія застаріла. YouTube часто змінюється, тож варто оновити:')}</p>
                  <Command text="winget upgrade yt-dlp" />
                </>
              )}
            </li>
          )
        })}
      </ul>
      <Button kind="ghost" icon={RefreshCw} className="mt-2 -ml-2" disabled={checking} onClick={() => void checkEnvironment()}>
        {checking ? t('Перевіряється…') : t('Перевірити ще раз')}
      </Button>
    </div>
  )
}
