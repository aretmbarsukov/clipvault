import { t, translate } from '@shared/i18n'
import { Check, ChevronDown, Copy, X, type LucideIcon } from 'lucide-react'
import { useEffect, useLayoutEffect, useId, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { api } from '../lib/api'

type ButtonKind = 'primary' | 'secondary' | 'ghost' | 'danger'

const KINDS: Record<ButtonKind, string> = {
  primary: 'bg-fg text-bg font-medium enabled:hover:bg-[#d4d4d8]',
  secondary: 'bg-raised border border-line text-fg enabled:hover:bg-hover enabled:hover:border-line-strong',
  ghost: 'text-muted enabled:hover:bg-hover enabled:hover:text-fg',
  danger: 'border border-bad/40 bg-bad/10 text-bad enabled:hover:bg-bad/20'
}

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  kind?: ButtonKind
  icon?: LucideIcon
}

export function Button({ kind = 'secondary', icon: Icon, className = '', children, ...props }: ButtonProps): ReactNode {
  return (
    <button
      type="button"
      className={`inline-flex h-8 shrink-0 items-center justify-center gap-2 rounded-md px-3 whitespace-nowrap transition-colors disabled:opacity-40 ${KINDS[kind]} ${className}`}
      {...props}
    >
      {Icon && <Icon size={15} strokeWidth={1.75} aria-hidden />}
      {children}
    </button>
  )
}

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: LucideIcon
  label: string
}

export function IconButton({ icon: Icon, label, className = '', ...props }: IconButtonProps): ReactNode {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      className={`text-muted enabled:hover:bg-hover enabled:hover:text-fg inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors disabled:opacity-30 ${className}`}
      {...props}
    >
      <Icon size={15} strokeWidth={1.75} aria-hidden />
    </button>
  )
}

export function Modal({
  title,
  onClose,
  children,
  footer,
  width = 440
}: {
  title: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  width?: number
}): ReactNode {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => {
    const dialog = ref.current
    if (!dialog || dialog.open) return
    dialog.showModal()
    // Саме вікно віддає фокус кнопці «Закрити», а autoFocus спрацьовує ще до його появи.
    dialog.querySelector<HTMLElement>('[data-autofocus]')?.focus()
  }, [])
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      // mousedown, а не click: виділення тексту, що закінчилося за межами вікна, не має його закривати.
      onMouseDown={(event) => event.target === ref.current && onClose()}
      style={{ width }}
      className="no-drag border-line bg-card text-fg m-auto max-h-[86vh] max-w-[92vw] overflow-hidden rounded-xl border p-0 shadow-2xl shadow-black/50"
    >
      <div className="flex max-h-[86vh] flex-col">
        <header className="flex items-center justify-between px-5 pt-4 pb-3">
          <h2 id={titleId} className="text-[15px] font-semibold">
            {title}
          </h2>
          <IconButton icon={X} label={t('Закрити')} onClick={onClose} className="-mr-1.5" />
        </header>
        <div className="min-h-0 overflow-y-auto px-5 pb-5">{children}</div>
        {footer && <footer className="border-line flex justify-end gap-2 border-t px-5 py-3">{footer}</footer>}
      </div>
    </dialog>
  )
}

export interface MenuItem {
  label: string
  icon?: LucideIcon
  danger?: boolean
  checked?: boolean
  disabled?: boolean
  onSelect: () => void
}

function scrollArea(from: HTMLElement): HTMLElement {
  for (let node = from.parentElement; node; node = node.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(node).overflowY)) return node
  }
  return document.documentElement
}

export function Menu({ trigger, items }: { trigger: (open: () => void, isOpen: boolean) => ReactNode; items: MenuItem[] }): ReactNode {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const [above, setAbove] = useState(false)

  // Унизу прокрутки меню не влазить під кнопку, тож відкривається вгору.
  useLayoutEffect(() => {
    if (!open || !root.current || !list.current) return
    const button = root.current.getBoundingClientRect()
    const area = scrollArea(root.current).getBoundingClientRect()
    const height = list.current.offsetHeight + 4
    setAbove(button.bottom + height > area.bottom && button.top - height > area.top)
  }, [open])

  useEffect(() => {
    if (!open) return
    list.current?.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true })
    const onDown = (event: MouseEvent): void => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [open])

  const onKeyDown = (event: React.KeyboardEvent): void => {
    if (event.key === 'Escape') {
      setOpen(false)
      root.current?.querySelector('button')?.focus()
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const buttons = [...(list.current?.querySelectorAll<HTMLButtonElement>('button:enabled') ?? [])]
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
    buttons.at((index + (event.key === 'ArrowDown' ? 1 : -1)) % buttons.length)?.focus()
  }

  return (
    <div ref={root} className="relative" onKeyDown={open ? onKeyDown : undefined}>
      {trigger(() => setOpen((value) => !value), open)}
      {open && (
        <div
          ref={list}
          role="menu"
          className={`border-line bg-raised absolute right-0 z-30 max-h-72 min-w-52 overflow-y-auto rounded-lg whitespace-nowrap border p-1 shadow-xl shadow-black/40 ${above ? 'bottom-full mb-1' : 'mt-1'}`}
        >
          {items.map(({ label, icon: Icon, danger, checked, disabled, onSelect }) => (
            <button
              key={label}
              type="button"
              role="menuitem"
              disabled={disabled}
              onClick={() => {
                setOpen(false)
                onSelect()
              }}
              className={`enabled:hover:bg-hover focus-visible:bg-hover flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-left transition-colors focus-visible:outline-none disabled:opacity-40 ${danger ? 'text-bad' : ''}`}
            >
              {Icon && <Icon size={15} strokeWidth={1.75} aria-hidden />}
              <span className="flex-1">{label}</span>
              {checked && <Check size={14} aria-label={t('Вибрано')} />}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export function Select<T extends string>({
  label,
  hint,
  value,
  options,
  disabled,
  onChange
}: {
  label: string
  hint?: string
  value: T
  options: { value: T; label: string }[]
  disabled?: boolean
  onChange: (value: T) => void
}): ReactNode {
  return (
    <label className="block">
      <span className="text-muted mb-1.5 block text-xs">{label}</span>
      <span className="relative block">
        <select
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value as T)}
          className="field appearance-none pr-8 disabled:opacity-50"
        >
          {options.map((option) => (
            <option key={option.value} value={option.value} className="bg-raised">
              {translate(option.label)}
            </option>
          ))}
        </select>
        <ChevronDown size={14} className="text-faint pointer-events-none absolute top-2.25 right-2.5" aria-hidden />
      </span>
      {hint && <span className="text-faint mt-1.5 block text-xs">{hint}</span>}
    </label>
  )
}

/** Кілька варіантів, які видно всі одразу. */
export function Segments<T extends string>({
  label,
  value,
  options,
  disabled,
  onChange
}: {
  label: string
  value: T
  /** faded: вибрати можна, але цього варіанта тут немає. */
  options: { value: T; label: string; title?: string; faded?: boolean }[]
  disabled?: boolean
  onChange: (value: T) => void
}): ReactNode {
  return (
    <div>
      <span className="text-muted mb-1.5 block text-xs">{label}</span>
      <div role="radiogroup" aria-label={label} className="bg-bg border-line flex rounded-md border p-0.5">
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={option.value === value}
            title={option.title}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            className={`h-6.5 flex-1 rounded px-2.5 whitespace-nowrap tabular-nums transition-colors disabled:opacity-50 ${option.value === value ? 'bg-hover text-fg' : option.faded ? 'text-line-strong enabled:hover:text-muted' : 'text-muted enabled:hover:text-fg'}`}
          >
            {translate(option.label)}
          </button>
        ))}
      </div>
    </div>
  )
}

export function Toggle({
  label,
  hint,
  checked,
  disabled,
  onChange
}: {
  label: string
  hint?: string
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
}): ReactNode {
  return (
    <label className={`relative flex items-start gap-3 ${disabled ? 'opacity-50' : 'cursor-pointer'}`}>
      <input
        type="checkbox"
        role="switch"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        className="peer sr-only"
      />
      <span
        aria-hidden
        className="bg-line-strong peer-checked:bg-fg after:bg-fg peer-checked:after:bg-bg mt-0.5 h-[18px] w-8 shrink-0 rounded-full p-0.5 transition-colors peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[#71717a] after:block after:size-3.5 after:rounded-full after:transition-transform after:content-[''] peer-checked:after:translate-x-3.5"
      />
      <span>
        <span className="block">{label}</span>
        {hint && <span className="text-faint mt-0.5 block text-xs leading-[18px]">{hint}</span>}
      </span>
    </label>
  )
}

export function Checkbox({ label, checked, onChange }: { label: string; checked: boolean; onChange: (checked: boolean) => void }): ReactNode {
  return (
    <input
      type="checkbox"
      aria-label={label}
      title={label}
      checked={checked}
      onChange={(event) => onChange(event.target.checked)}
      className="size-3.5 shrink-0 cursor-pointer accent-[#fafafa]"
    />
  )
}

export function CopyButton({ text, label = t('Копіювати') }: { text: string; label?: string }): ReactNode {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <Button
      kind="ghost"
      icon={copied ? Check : Copy}
      className="h-7 px-2 text-xs"
      disabled={!text}
      onClick={() => void api.copyText(text).then(() => setCopied(true))}
    >
      {copied ? t('Скопійовано') : label}
    </Button>
  )
}

export function FolderField({
  label,
  value,
  placeholder,
  hint,
  pickLabel,
  onPick,
  onChange
}: {
  label: string
  value: string
  placeholder?: string
  hint?: string
  pickLabel: string
  onPick: () => Promise<string | null>
  onChange: (value: string) => void
}): ReactNode {
  const id = useId()
  return (
    <div>
      <label htmlFor={id} className="text-muted mb-1.5 block text-xs">
        {label}
      </label>
      <div className="flex gap-2">
        <input id={id} value={value} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} className="field" />
        <Button onClick={() => void onPick().then((path) => path && onChange(path))}>{pickLabel}</Button>
      </div>
      {hint && <p className="text-faint mt-1.5 text-xs">{hint}</p>}
    </div>
  )
}
