import { t } from '@shared/i18n'
import { Download, Plus, Trash2, Upload } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { MAX_EXAMPLES, MAX_RULE_LENGTH, MAX_RULES, type MemoryExample } from '@shared/ai'
import { api } from '../../lib/api'
import { formatDate } from '../../lib/format'
import { attempt, closeModal, toast, useStore } from '../../store'
import { Button, Checkbox, IconButton, Modal, Toggle } from '../ui'
import { REASON_LABELS, TYPES } from './labels'

function describe({ kind, reason, aiCar, car, shotType, hypeScore }: MemoryExample): { title: string; details: string } {
  const scene = [t(TYPES[shotType]), t('Hype {0}/10', hypeScore)]
  if (kind === 'car') return { title: car, details: [aiCar && t('ШІ казав: {0}', aiCar), scene[0]].filter(Boolean).join(' · ') }
  if (kind === 'top') return { title: t('Топ'), details: [car || aiCar, ...scene].filter(Boolean).join(' · ') }
  return { title: reason ? t(REASON_LABELS[reason]) : t('Погано'), details: [car || aiCar, ...scene].filter(Boolean).join(' · ') }
}

/** Правила й приклади діють одразу, окремо від кнопки «Зберегти» в налаштуваннях. */
export function AiMemorySection(): ReactNode {
  const { enabled, rules, examples } = useStore((s) => s.memory)
  const [text, setText] = useState('')
  const [all, setAll] = useState(false)
  const forget = (id: string): void => void attempt(() => api.forgetMemory([id]))
  const teach = (): void => void attempt(() => api.saveRule({ id: null, text, enabled: true })).then((ok) => ok && setText(''))
  const sorted = [...examples].sort((a, b) => b.at - a.at)
  const shown = all ? sorted : sorted.slice(0, 5)
  return (
    <div className="space-y-4">
      <Toggle
        label={t('Враховувати мої вподобання')}
        hint={t('Правила й кілька останніх виправлень додаються до кожного запиту. Кількість запитів від цього не росте.')}
        checked={enabled}
        onChange={(value) => void attempt(() => api.setMemoryEnabled(value))}
      />
      <div>
        <p className="text-muted mb-1.5 text-xs">{t('Мої правила')}</p>
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            if (text.trim()) teach()
          }}
        >
          <input value={text} maxLength={MAX_RULE_LENGTH} placeholder={t('Темно-зелена BMW у цьому стилі частіше G80')} aria-label={t('Нове правило')} onChange={(event) => setText(event.target.value)} className="field" />
          <Button type="submit" icon={Plus} disabled={!text.trim() || rules.length >= MAX_RULES}>{t('Навчити')}</Button>
        </form>
        {rules.length > 0 && (
          <ul aria-label={t('Мої правила')} className="divide-line mt-2 divide-y">
            {rules.map((rule) => (
              <li key={rule.id} className="flex items-center gap-2.5 py-1">
                <Checkbox label={t('Правило діє')} checked={rule.enabled} onChange={(value) => void attempt(() => api.saveRule({ ...rule, enabled: value }))} />
                <span className={`min-w-0 flex-1 select-text ${rule.enabled ? '' : 'text-faint'}`}>{rule.text}</span>
                <IconButton icon={Trash2} label={t('Видалити правило')} onClick={() => forget(rule.id)} />
              </li>
            ))}
          </ul>
        )}
      </div>
      <div>
        <p className="text-muted mb-1.5 text-xs">{t('Мої виправлення: {0} з {1}', examples.length, MAX_EXAMPLES)}</p>
        {examples.length ? (
          <ul aria-label={t('Мої виправлення')} className="divide-line divide-y">
            {shown.map((example) => {
              const { title, details } = describe(example)
              return (
                <li key={example.id} className="flex items-center gap-3 py-1.5">
                  <span className="bg-raised h-10 w-17 shrink-0 overflow-hidden rounded">
                    {example.crop && <img src={`data:image/jpeg;base64,${example.crop}`} alt="" className="size-full object-cover" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{title}</span>
                    <span className="text-faint block truncate text-xs">{details}</span>
                  </span>
                  <span className="text-faint text-xs tabular-nums">{formatDate(new Date(example.at).toISOString())}</span>
                  <IconButton icon={Trash2} label={t('Забути це виправлення')} onClick={() => forget(example.id)} />
                </li>
              )
            })}
          </ul>
        ) : (
          <p className="text-faint text-xs">{t('З’являться, коли ви поставите «Топ», назвете причину викидання або зміните машину.')}</p>
        )}
        {sorted.length > shown.length && <Button kind="ghost" className="mt-1 -ml-2 h-7 text-xs" onClick={() => setAll(true)}>{t('Показати всі ({0})', sorted.length)}</Button>}
      </div>
      <div className="flex gap-2">
        <Button icon={Upload} disabled={!rules.length && !examples.length} onClick={() => void attempt(async () => (await api.exportMemory()) && toast(t('Пам’ять ШІ збережено у файл')))}>{t('Експорт')}</Button>
        <Button
          icon={Download}
          onClick={() =>
            void attempt(async () => {
              const added = await api.importMemory()
              if (added !== null) toast(t('Додано записів: {0}', added), added ? 'success' : 'info')
            })
          }
        >{t('Імпорт')}</Button>
      </div>
    </div>
  )
}

export function AiMemoryModal(): ReactNode {
  return (
    <Modal title={t('Моя пам’ять AI')} width={560} onClose={closeModal}>
      <AiMemorySection />
    </Modal>
  )
}
