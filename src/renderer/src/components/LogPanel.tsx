import { t } from '@shared/i18n'
import { ChevronRight, Trash2 } from 'lucide-react'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { clearLogs, useStore } from '../store'
import { CopyButton, IconButton } from './ui'

export function LogPanel(): ReactNode {
  const logs = useStore((s) => s.logs)
  const [open, setOpen] = useState(false)
  const view = useRef<HTMLDivElement>(null)
  // Автоскрол вимикається, коли користувач прокрутив угору, і повертається внизу.
  const pinned = useRef(true)

  useLayoutEffect(() => {
    if (open && pinned.current && view.current) view.current.scrollTop = view.current.scrollHeight
  }, [logs, open])

  return (
    <section className="border-line shrink-0 border-t">
      <div className="flex h-9 items-center gap-1 pr-3 pl-5">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => {
            pinned.current = true
            setOpen(!open)
          }}
          className="text-muted hover:text-fg flex h-full min-w-0 flex-1 items-center gap-2 text-left text-xs transition-colors"
        >
          <ChevronRight size={14} className={`shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} aria-hidden />
          {t('Лог терміналу')}
          {!open && <span className="text-faint ml-2 truncate font-mono text-[11px]">{logs.at(-1)?.text}</span>}
        </button>
        {open && (
          <>
            <CopyButton text={logs.map((l) => l.text).join('\n')} />
            <IconButton icon={Trash2} label={t('Очистити лог')} disabled={!logs.length} onClick={clearLogs} />
          </>
        )}
      </div>
      {open && (
        <div
          ref={view}
          onScroll={({ currentTarget: el }) => (pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24)}
          className="text-muted h-56 overflow-y-auto px-5 pb-3 font-mono text-[11px] leading-[17px] break-all whitespace-pre-wrap select-text"
        >
          {logs.length ? (
            logs.map((line) => (
              <div key={line.id} className={/^ERROR|^▸ (Помилка|Ошибка)/.test(line.text) ? 'text-bad' : line.text.startsWith('▸') ? 'text-fg' : ''}>
                {line.text}
              </div>
            ))
          ) : (
            <p className="text-faint">{t('Тут з’явиться вивід yt-dlp та ffmpeg.')}</p>
          )}
        </div>
      )}
    </section>
  )
}
