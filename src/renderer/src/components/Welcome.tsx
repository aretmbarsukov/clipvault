import { t } from '@shared/i18n'
import { FolderOpen, Plus } from 'lucide-react'
import type { ReactNode } from 'react'
import { LANGUAGES } from '@shared/types'
import { api } from '../lib/api'
import { attempt, openModal, updateSettings, useStore } from '../store'
import { EnvironmentList } from './Environment'
import { Button, Select } from './ui'

/** Порожній стан: заодно слугує онбордингом для першого запуску. */
export function Welcome(): ReactNode {
  const settings = useStore((s) => s.settings)
  if (!settings) return null
  const pickRoot = (): Promise<boolean> =>
    attempt(async () => {
      const rootDir = await api.pickFolder(settings.rootDir)
      if (rootDir) await updateSettings({ rootDir })
    })
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-130 px-8 pt-[9vh] pb-12">
        <h1 className="text-xl font-semibold">{t('Створіть перший проєкт')}</h1>
        <p className="text-muted mt-2 text-sm leading-6">{t('Один проєкт відповідає одній папці з кліпами. Додайте посилання на YouTube, вставте таймкоди й завантажте лише потрібні відрізки.')}</p>
        <div className="mt-5 flex items-center gap-3">
          <Button kind="primary" icon={Plus} onClick={() => openModal({ type: 'newProject' })}>{t('Новий проєкт')}</Button>
          <kbd className="text-faint font-sans text-xs">Ctrl+N</kbd>
        </div>

        <div className="mt-10">
          <Select label={t('Мова')} value={settings.language} options={LANGUAGES} onChange={(language) => void attempt(() => updateSettings({ language }))} />
        </div>

        <h2 className="mt-8 mb-2 font-medium">{t('Де зберігати проєкти')}</h2>
        <div className="border-line flex items-center gap-3 rounded-lg border py-2 pr-2 pl-3.5">
          <span className="text-muted min-w-0 flex-1 truncate select-text" title={settings.rootDir}>
            {settings.rootDir}
          </span>
          <Button icon={FolderOpen} onClick={() => void pickRoot()}>{t('Змінити')}</Button>
        </div>

        <h2 className="mt-8 mb-2 font-medium">{t('Потрібні програми')}</h2>
        <EnvironmentList />
      </div>
    </div>
  )
}
