import { t } from '@shared/i18n'
import { Plus, RotateCcw } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { groupCars } from '@shared/ai-filter'
import type { Analysis } from '@shared/ai'
import { api } from '../../lib/api'
import { attempt } from '../../store'
import { Modal } from '../ui'

const ROW = 'hover:bg-hover focus-visible:bg-hover flex h-9 w-full items-center gap-2.5 rounded-md px-2.5 text-left transition-colors focus-visible:outline-none'

/** Інша машина для кадру: вибір групи або нова назва. Виправлення стає прикладом для ШІ. */
export function CarPicker({ analysis, shotIds, current, onClose }: { analysis: Analysis; shotIds: number[]; current: string | null; onClose: () => void }): ReactNode {
  const [text, setText] = useState('')
  const query = text.trim().toLowerCase()
  const groups = groupCars(analysis).filter((g) => g.label.toLowerCase().includes(query))
  const isNew = query !== '' && !groups.some((g) => g.label.toLowerCase() === query)
  const manual = analysis.shots.some((s) => shotIds.includes(s.id) && s.manualKey !== null)
  const assign = (target: { key: string } | { label: string } | null): void => {
    onClose()
    void attempt(() => api.assignShots(analysis.videoId, shotIds, target))
  }
  return (
    <Modal title={t('Яка це машина?')} onClose={onClose} width={400}>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          if (groups[0] && query) assign({ key: groups[0].key })
          else if (isNew) assign({ label: text })
        }}
      >
        <input data-autofocus value={text} maxLength={60} placeholder="BMW M3 G80" aria-label={t('Назва машини')} onChange={(event) => setText(event.target.value)} className="field" />
      </form>
      <div className="mt-2 max-h-72 overflow-y-auto">
        {groups.map((group) => (
          <button key={group.key} type="button" aria-pressed={group.key === current} onClick={() => assign({ key: group.key })} className={ROW}>
            <span className="min-w-0 flex-1 truncate">{group.label}</span>
            <span className="text-faint text-xs tabular-nums">{group.key === current ? t('зараз') : group.count}</span>
          </button>
        ))}
        {isNew && (
          <button type="button" onClick={() => assign({ label: text })} className={ROW}>
            <Plus size={15} strokeWidth={1.75} aria-hidden />
            <span className="truncate">{t('Нова машина: {0}', text.trim())}</span>
          </button>
        )}
        {manual && (
          <button type="button" onClick={() => assign(null)} className={`${ROW} text-muted`}>
            <RotateCcw size={15} strokeWidth={1.75} aria-hidden />
            {t('Повернути відповідь ШІ')}
          </button>
        )}
      </div>
    </Modal>
  )
}
