import { t } from '@shared/i18n'
import { CircleAlert, CircleCheck, Info, X } from 'lucide-react'
import { useEffect, useRef, type ReactNode } from 'react'
import { dismissToast, useStore } from '../store'
import { IconButton } from './ui'

const ICONS = { success: CircleCheck, error: CircleAlert, info: Info }
const COLORS = { success: 'text-ok', error: 'text-bad', info: 'text-muted' }

export function Toasts(): ReactNode {
  const toasts = useStore((s) => s.toasts)
  const ref = useRef<HTMLDivElement>(null)

  // Popover потрапляє у верхній шар, тому повідомлення видно і поверх модальних вікон.
  useEffect(() => {
    const element = ref.current
    if (!element) return
    if (element.matches(':popover-open')) element.hidePopover()
    if (toasts.length) element.showPopover()
  }, [toasts])

  return (
    <div
      ref={ref}
      popover="manual"
      role="status"
      aria-live="polite"
      className="text-fg fixed inset-auto right-4 bottom-27 m-0 w-90 flex-col gap-2 overflow-visible bg-transparent p-0 open:flex"
    >
      {toasts.map(({ id, kind, message }) => {
        const Icon = ICONS[kind]
        return (
          <div key={id} className="border-line bg-raised flex items-start gap-2.5 rounded-lg border py-2 pr-2 pl-3 shadow-xl shadow-black/40">
            <Icon size={16} strokeWidth={1.75} className={`mt-1 shrink-0 ${COLORS[kind]}`} aria-hidden />
            <p className="min-w-0 flex-1 py-0.5 break-words select-text">{message}</p>
            <IconButton icon={X} label={t('Закрити')} className="size-6" onClick={() => dismissToast(id)} />
          </div>
        )
      })}
    </div>
  )
}
