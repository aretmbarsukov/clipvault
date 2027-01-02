import { t, translate } from '@shared/i18n'
import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { ENCODER_LABELS, ENCODERS, LANGUAGES, MARK_MODES, PREVIEW_QUALITIES, PROXY_QUALITIES, type CleanupPreview, type DeleteMode, type Environment, type Settings } from '@shared/types'
import { shiftTimecodes } from '@shared/timecode-tools'
import { CHANGELOG } from '../changelog'
import { api } from '../lib/api'
import { allClips, errorText, files, formatBytes } from '../lib/format'
import { attempt, checkEnvironment, closeModal, editTimecodes, openModal, selectProject, toast, updateSettings, useStore, type ModalState } from '../store'
import { AiMemoryModal, AiMemorySection } from './ai/AiMemory'
import { EnvironmentList } from './Environment'
import { ClipModal } from './ClipModal'
import { DownloadModal } from './DownloadModal'
import { OptionsForm } from './Options'
import { ExportQuality } from './Quality'
import { Button, FolderField, Modal, Select, Toggle } from './ui'

/** Дія всередині модального вікна: блокує повторні натискання та показує помилку на місці. */
function useAction(): { pending: boolean; error: string | null; perform: (action: () => unknown) => Promise<void> } {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const perform = async (action: () => unknown): Promise<void> => {
    setPending(true)
    setError(null)
    try {
      await action()
      closeModal()
    } catch (reason) {
      setError(errorText(reason))
      setPending(false)
    }
  }
  return { pending, error, perform }
}

const ErrorText = ({ text }: { text: string | null }): ReactNode =>
  text && (
    <p role="alert" className="text-bad mt-4 select-text">
      {text}
    </p>
  )

function NewProjectModal(): ReactNode {
  const rootDir = useStore((s) => s.settings?.rootDir ?? '')
  const [name, setName] = useState('')
  const [note, setNote] = useState('')
  const [folder, setFolder] = useState('')
  const { pending, error, perform } = useAction()
  const submit = (event: FormEvent): void => {
    event.preventDefault()
    void perform(async () => {
      const project = await api.createProject({ name, note, folder: folder.trim() || null })
      selectProject(project.id)
    })
  }
  return (
    <Modal
      title={t('Новий проєкт')}
      onClose={closeModal}
      footer={
        <>
          <Button kind="ghost" onClick={closeModal}>{t('Скасувати')}</Button>
          <Button kind="primary" type="submit" form="new-project" disabled={pending || !name.trim()}>{t('Створити')}</Button>
        </>
      }
    >
      <form id="new-project" onSubmit={submit} className="space-y-4">
        <label className="block">
          <span className="text-muted mb-1.5 block text-xs">{t('Назва')}</span>
          <input data-autofocus value={name} maxLength={120} onChange={(event) => setName(event.target.value)} className="field" />
        </label>
        <label className="block">
          <span className="text-muted mb-1.5 block text-xs">{t('Нотатка, необов’язково')}</span>
          <input value={note} maxLength={500} placeholder={t('Трек, BPM, ідея ролика')} onChange={(event) => setNote(event.target.value)} className="field" />
        </label>
        <FolderField
          label={t('Папка')}
          value={folder}
          placeholder={t('Автоматично')}
          hint={folder ? undefined : t('Буде створено в {0}', rootDir)}
          pickLabel={t('Обрати')}
          onPick={() => api.pickFolder(folder || rootDir)}
          onChange={setFolder}
        />
      </form>
      <ErrorText text={error} />
    </Modal>
  )
}

function DeleteModeChoice({ mode, onChange }: { mode: DeleteMode; onChange: (mode: DeleteMode) => void }): ReactNode {
  const choices = [
    { value: 'trash', label: t('Перемістити в Кошик'), hint: t('Можна відновити. Місце звільниться після очищення Кошика.') },
    { value: 'permanent', label: t('Видалити назавжди'), hint: t('Місце звільниться одразу. Відновити файли не вийде.') }
  ] as const
  return (
    <fieldset className="mt-4 space-y-2">
      <legend className="sr-only">{t('Спосіб видалення')}</legend>
      {choices.map(({ value, label, hint }) => (
        <label
          key={value}
          className={`flex cursor-pointer items-start gap-3 rounded-lg border px-3.5 py-2.5 transition-colors ${mode === value ? 'border-line-strong bg-raised' : 'border-line hover:border-line-strong'}`}
        >
          <input type="radio" name="delete-mode" checked={mode === value} onChange={() => onChange(value)} className="mt-1 accent-[#fafafa]" />
          <span>
            <span className="block">{label}</span>
            <span className="text-muted block text-xs">{hint}</span>
          </span>
        </label>
      ))}
    </fieldset>
  )
}

function usePreview(ids: string[]): { preview: CleanupPreview | null; failed: string | null } {
  const [preview, setPreview] = useState<CleanupPreview | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const key = ids.join()
  useEffect(() => {
    void api.previewCleanup(key.split(',')).then(setPreview, (reason: unknown) => setFailed(errorText(reason)))
  }, [key])
  return { preview, failed }
}

const ForeignNote = ({ count }: { count: number }): ReactNode =>
  count > 0 && (
    <p className="text-muted mt-2">{t('У папці є ще {0}, що не є кліпами. Вони залишаться на місці.', files(count))}</p>
  )

function CleanupModal({ projectIds, bulk }: { projectIds: string[]; bulk: boolean }): ReactNode {
  const { preview, failed } = usePreview(projectIds)
  const [mode, setMode] = useState<DeleteMode>('trash')
  const { pending, error, perform } = useAction()
  const confirm = (): Promise<void> =>
    perform(async () => {
      await api.cleanup(projectIds, mode)
      toast(mode === 'trash' ? t('{0} у Кошику', files(preview?.files ?? 0)) : t('Звільнено {0}', formatBytes(preview?.bytes ?? 0)))
    })
  return (
    <Modal
      title={bulk ? t('Очистити всі завершені') : t('Очистити ісходники')}
      onClose={closeModal}
      footer={
        <>
          <Button kind="ghost" onClick={closeModal}>{t('Скасувати')}</Button>
          <Button kind="danger" disabled={pending || !preview?.files} onClick={() => void confirm()}>
            {pending ? t('Видаляється…') : mode === 'trash' ? t('Перемістити в Кошик') : t('Видалити назавжди')}
          </Button>
        </>
      }
    >
      {preview ? (
        <>
          <p>
            {t('Буде видалено')}{' '}
            <strong className="font-semibold tabular-nums">
              {files(preview.files)} ({formatBytes(preview.bytes)})
            </strong>
            {t('. Посилання, таймкоди й нотатки залишаться, тож кліпи можна буде завантажити знову.')}
          </p>
          {bulk && (
            <ul className="border-line divide-line mt-3 max-h-44 divide-y overflow-y-auto rounded-lg border">
              {preview.projects.map((project) => (
                <li key={project.id} className="flex justify-between gap-4 px-3.5 py-2">
                  <span className="truncate">{project.name}</span>
                  <span className="text-muted shrink-0 tabular-nums">{formatBytes(project.bytes)}</span>
                </li>
              ))}
            </ul>
          )}
          <ForeignNote count={preview.foreignFiles} />
          <DeleteModeChoice mode={mode} onChange={setMode} />
        </>
      ) : (
        !failed && <p className="text-muted">{t('Рахуємо файли…')}</p>
      )}
      <ErrorText text={failed ?? error} />
    </Modal>
  )
}

function DeleteProjectModal({ projectId }: { projectId: string }): ReactNode {
  const project = useStore((s) => s.projects.find((p) => p.id === projectId))
  const { preview, failed } = usePreview([projectId])
  const [mode, setMode] = useState<DeleteMode>('trash')
  const { pending, error, perform } = useAction()
  if (!project) return null
  return (
    <Modal
      title={t('Видалити проєкт повністю')}
      onClose={closeModal}
      footer={
        <>
          <Button kind="ghost" onClick={closeModal}>{t('Скасувати')}</Button>
          <Button
            kind="danger"
            disabled={pending || !preview}
            onClick={() => void perform(async () => {
              await api.deleteProject(projectId, mode)
              toast(t('Проєкт видалено'))
            })}
          >
            {pending ? t('Видаляється…') : t('Видалити проєкт')}
          </Button>
        </>
      }
    >
      <p>
        {t('«{0}» зникне зі списку разом із посиланнями, таймкодами й нотаткою. Це не можна скасувати.', project.name)}
        {preview && preview.files > 0 && t(' Також буде видалено {0} ({1}).', files(preview.files), formatBytes(preview.bytes))}
      </p>
      {preview && <ForeignNote count={preview.foreignFiles} />}
      {preview && preview.files > 0 && <DeleteModeChoice mode={mode} onChange={setMode} />}
      <ErrorText text={failed ?? error} />
    </Modal>
  )
}

function encoderHint(environment: Environment | null): string {
  if (!environment?.encoder) return t('Кожен енкодер перевіряється коротким тестом. Якщо відеокарта не впорається, кліп закодує процесор.')
  const color = environment.toneMapping ? '' : t(' У цьому ffmpeg немає zscale, тому кольори HDR-кліпів будуть неточними.')
  return t('Зараз працює: {0}. Якщо відеокарта не впорається, кліп закодує процесор.{1}', ENCODER_LABELS[environment.encoder], color)
}

function SettingsModal(): ReactNode {
  const environment = useStore((s) => s.environment)
  const saved = useStore((s) => s.settings)!
  const projects = useStore((s) => s.projects)
  const [draft, setDraft] = useState<Settings>(saved)
  const { pending, error, perform } = useAction()
  const patch = (value: Partial<Settings>): void => setDraft((current) => ({ ...current, ...value }))

  const finished = projects.filter((p) => p.status === 'done' && allClips(p).some((c) => c.fileName))
  const finishedBytes = finished.reduce((sum, p) => sum + p.stats.bytes, 0)

  const save = (): Promise<void> =>
    perform(async () => {
      await updateSettings(draft)
      toast(t('Налаштування збережено'))
      if (draft.ytDlpPath !== saved.ytDlpPath || draft.ffmpegPath !== saved.ffmpegPath || draft.encoder !== saved.encoder) {
        void checkEnvironment()
      }
    })

  return (
    <Modal
      title={t('Налаштування')}
      width={620}
      onClose={closeModal}
      footer={
        <>
          <Button kind="ghost" onClick={closeModal}>{t('Скасувати')}</Button>
          <Button kind="primary" disabled={pending} onClick={() => void save()}>{t('Зберегти')}</Button>
        </>
      }
    >
      <Select label={t('Мова')} value={draft.language} options={LANGUAGES} onChange={(language) => patch({ language })} />
      <h3 className="mt-7 mb-2 font-medium">{t('Програми')}</h3>
      <EnvironmentList />
      <div className="mt-3 space-y-4">
        <FolderField
          label={t('Шлях до yt-dlp.exe')}
          value={draft.ytDlpPath}
          placeholder={t('Автоматично, з PATH')}
          pickLabel={t('Обрати')}
          onPick={() => api.pickExecutable(t('Оберіть yt-dlp.exe'))}
          onChange={(ytDlpPath) => patch({ ytDlpPath })}
        />
        <FolderField
          label={t('Шлях до ffmpeg.exe')}
          value={draft.ffmpegPath}
          placeholder={t('Автоматично, з PATH')}
          pickLabel={t('Обрати')}
          onPick={() => api.pickExecutable(t('Оберіть ffmpeg.exe'))}
          onChange={(ffmpegPath) => patch({ ffmpegPath })}
        />
      </div>

      <h3 className="mt-7 mb-3 font-medium">{t('Перегляд і розмітка')}</h3>
      <div className="grid grid-cols-2 gap-4">
        <Select
          label={t('Як відмічати моменти')}
          value={draft.markMode}
          options={MARK_MODES}
          hint={t('Обидва способи працюють з одним списком, перемкнути можна й біля відео.')}
          onChange={(markMode) => patch({ markMode })}
        />
        <Select
          label={t('Якість перегляду')}
          value={draft.previewQuality}
          options={PREVIEW_QUALITIES}
          hint={t('Лише для плеєра. Кліпи качаються у вибраній для них якості.')}
          onChange={(previewQuality) => patch({ previewQuality })}
        />
      </div>

      <h3 className="mt-7 mb-3 font-medium">{t('Моя пам’ять AI')}</h3>
      <AiMemorySection />

      <h3 className="mt-7 mb-3 font-medium">{t('Кодування відео')}</h3>
      <Select
        label={t('Енкодер H.264')}
        value={draft.encoder}
        options={ENCODERS}
        hint={encoderHint(draft.encoder === saved.encoder ? environment : null)}
        onChange={(encoder) => patch({ encoder })}
      />

      <h3 className="mt-7 mb-3 font-medium">{t('Сховище')}</h3>
      <FolderField
        label={t('Коренева папка для проєктів')}
        value={draft.rootDir}
        hint={t('Діє для нових проєктів. Наявні залишаються у своїх папках.')}
        pickLabel={t('Обрати')}
        onPick={() => api.pickFolder(draft.rootDir)}
        onChange={(rootDir) => patch({ rootDir })}
      />
      <div className="mt-4 flex items-center justify-between gap-4">
        <p className="text-muted">
          {finished.length ? t('Завершені проєкти займають {0}', formatBytes(finishedBytes)) : t('Немає завершених проєктів із файлами')}
        </p>
        <Button
          disabled={!finished.length}
          onClick={() => openModal({ type: 'cleanup', projectIds: finished.map((p) => p.id), bulk: true })}
        >{t('Очистити всі завершені')}</Button>
      </div>

      <div className="mt-4">
        <Select
          label={t('Якість легкої копії для AI-розбору')}
          value={draft.proxyQuality}
          options={PROXY_QUALITIES}
          hint={t('Із копії 720p кліпи в 720p вирізаються одразу, без повторного скачування.')}
          onChange={(proxyQuality) => patch({ proxyQuality })}
        />
      </div>
      <div className="mt-4">
        <Toggle
          label={t('Прибирати легку копію після скачування нарізки')}
          hint={t('Копія для перегляду нарізки видаляється, щойно всі затверджені кліпи на диску.')}
          checked={draft.cleanProxy}
          onChange={(cleanProxy) => patch({ cleanProxy })}
        />
      </div>
      <ProxyRow />
      <ConformRow />

      <h3 className="mt-7 mb-3 font-medium">{t('Завантаження у нових проєктах')}</h3>
      <OptionsForm value={draft.defaults} onChange={(value) => patch({ defaults: { ...draft.defaults, ...value } })} />

      <h3 className="mt-7 mb-3 font-medium">{t('Експорт ролика в нових проєктах')}</h3>
      <ExportQuality value={draft.exportDefaults} onChange={(value) => patch({ exportDefaults: { ...draft.exportDefaults, ...value } })} />

      <h3 className="mt-7 mb-2 font-medium">{t('Оновлення')}</h3>
      <UpdateRow />
      <ErrorText text={error} />
    </Modal>
  )
}

function ProxyRow(): ReactNode {
  const [storage, setStorage] = useState<{ videos: number; bytes: number } | null>(null)
  const refresh = (): Promise<boolean> => attempt(async () => setStorage(await api.proxyStorage()))
  useEffect(() => void refresh(), [])
  return (
    <div className="mt-4 flex min-h-8 items-center justify-between gap-4">
      <p className="text-muted tabular-nums">{storage?.videos ? t('Легкі копії: відео {0}, {1}', storage.videos, formatBytes(storage.bytes)) : t('Легких копій на диску немає')}</p>
      <Button disabled={!storage?.videos} onClick={() => void attempt(() => api.clearProxies()).then(refresh)}>{t('Очистити копії')}</Button>
    </div>
  )
}

function ConformRow(): ReactNode {
  const [storage, setStorage] = useState<{ files: number; bytes: number } | null>(null)
  const refresh = (): Promise<boolean> => attempt(async () => setStorage(await api.conformStorage()))
  useEffect(() => void refresh(), [])
  return (
    <div className="mt-3 flex min-h-8 items-center justify-between gap-4">
      <p className="text-muted tabular-nums">{storage?.files ? t('Кеш вихідників: {0}, {1}. Завдяки йому повторний рендер нічого не качає.', files(storage.files), formatBytes(storage.bytes)) : t('Кеш вихідників порожній')}</p>
      <Button disabled={!storage?.files} onClick={() => void attempt(() => api.clearConform()).then(refresh)}>{t('Очистити кеш')}</Button>
    </div>
  )
}

function UpdateRow(): ReactNode {
  const update = useStore((s) => s.update)
  if (!update) return null
  const text = {
    unsupported: t('ця версія не оновлюється сама, потрібен інсталятор'),
    idle: t('встановлено останню'),
    checking: t('перевіряємо…'),
    downloading: t('завантажується {0}…', update.newVersion),
    ready: t('{0} встановиться після закриття', update.newVersion),
    error: t('не вдалося перевірити оновлення')
  }[update.status]
  return (
    <div className="flex min-h-8 items-center justify-between gap-4">
      <p className="text-muted">{t('Версія {0}, {1}', update.currentVersion, text)}</p>
      <div className="flex gap-2">
        <Button kind="ghost" onClick={() => openModal({ type: 'whatsNew' })}>{t('Що нового')}</Button>
        {(update.status === 'idle' || update.status === 'error') && (
          <Button onClick={() => void api.checkForUpdates()}>{t('Перевірити')}</Button>
        )}
      </div>
    </div>
  )
}

function WhatsNewModal(): ReactNode {
  return (
    <Modal
      title={t('Що нового')}
      width={520}
      onClose={closeModal}
      footer={
        <Button kind="primary" onClick={closeModal}>
          {t('Зрозуміло')}
        </Button>
      }
    >
      <div className="space-y-6">
        {CHANGELOG.map(({ version, items }) => (
          <section key={version}>
            <h3 className="text-muted mb-2 text-xs">{t('Версія {0}', version)}</h3>
            <dl className="space-y-3.5">
              {items.map(({ title, text }) => (
                <div key={title}>
                  <dt className="font-medium">{translate(title)}</dt>
                  <dd className="text-muted">{t(text)}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Modal>
  )
}

function ShiftModal({ projectId, sourceId }: { projectId: string; sourceId: string }): ReactNode {
  const source = useStore((s) => s.projects.find((p) => p.id === projectId)?.sources.find((x) => x.id === sourceId))
  const [start, setStart] = useState('-1')
  const [end, setEnd] = useState('1')
  if (!source) return null
  const ms = (value: string): number => Math.round((Number(value.replace(',', '.')) || 0) * 1000)
  const apply = (event: FormEvent): void => {
    event.preventDefault()
    const duration = source.meta?.durationSec ?? null
    void editTimecodes(projectId, source, (text) => shiftTimecodes(text, ms(start), ms(end), duration)).then((ok) => ok && closeModal())
  }
  const fields = [
    { label: t('Початок, с'), value: start, set: setStart },
    { label: t('Кінець, с'), value: end, set: setEnd }
  ]
  return (
    <Modal
      title={t('Зсунути або розширити всі відрізки')}
      onClose={closeModal}
      footer={
        <>
          <Button kind="ghost" onClick={closeModal}>{t('Скасувати')}</Button>
          <Button kind="primary" type="submit" form="shift">{t('Застосувати')}</Button>
        </>
      }
    >
      <p className="text-muted">{t('Мінус зсуває раніше, плюс пізніше. Наприклад, −1 і 1 додають по секунді запасу з обох боків.')}</p>
      <form id="shift" onSubmit={apply} className="mt-4 grid grid-cols-2 gap-4">
        {fields.map(({ label, value, set }) => (
          <label key={label} className="block">
            <span className="text-muted mb-1.5 block text-xs">{label}</span>
            <input type="number" step="0.1" value={value} onChange={(event) => set(event.target.value)} className="field tabular-nums" />
          </label>
        ))}
      </form>
    </Modal>
  )
}

function ConfirmModal({ title, body, actions }: Extract<ModalState, { type: 'confirm' }>): ReactNode {
  const { pending, error, perform } = useAction()
  return (
    <Modal
      title={title}
      onClose={closeModal}
      footer={
        <>
          <Button kind="ghost" onClick={closeModal}>{t('Скасувати')}</Button>
          {actions.map((action) => (
            <Button key={action.label} kind={action.kind} disabled={pending} onClick={() => void perform(action.run)}>
              {action.label}
            </Button>
          ))}
        </>
      }
    >
      <p>{body}</p>
      <ErrorText text={error} />
    </Modal>
  )
}

export function Modals(): ReactNode {
  const modal = useStore((s) => s.modal)
  switch (modal?.type) {
    case 'newProject':
      return <NewProjectModal />
    case 'settings':
      return <SettingsModal />
    case 'cleanup':
      return <CleanupModal {...modal} />
    case 'deleteProject':
      return <DeleteProjectModal projectId={modal.projectId} />
    case 'download':
      return <DownloadModal projectId={modal.projectId} scope={modal.scope} />
    case 'clip':
      return <ClipModal key={modal.clipId} {...modal} />
    case 'shift':
      return <ShiftModal {...modal} />
    case 'aiMemory':
      return <AiMemoryModal />
    case 'whatsNew':
      return <WhatsNewModal />
    case 'confirm':
      return <ConfirmModal {...modal} />
    default:
      return null
  }
}
