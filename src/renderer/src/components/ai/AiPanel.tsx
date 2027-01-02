import { t, type TextKey } from '@shared/i18n'
import { KeyRound, LoaderCircle, RefreshCw, ScanSearch, Settings2, Square, Trash2 } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { DEFAULT_PARAMS, estimateRequests, type Analysis, type AnalysisRun, type AnalysisStage } from '@shared/ai'
import type { Project, Source } from '@shared/types'
import { api } from '../../lib/api'
import { attempt, loadAnalysis, openModal, useStore } from '../../store'
import { PlayerPanel } from '../player/PlayerPanel'
import { Button, IconButton, Select, Toggle } from '../ui'
import { AiResults } from './AiResults'
import { AiAccountsPanel, AiWizard, providerName } from './AiSetup'

const STAGES: Record<AnalysisStage, TextKey> = {
  proxy: 'Завантажуємо легку копію 480p',
  scenes: 'Шукаємо сцени, рух і гучні моменти',
  frames: 'Готуємо кадри',
  vision: 'ШІ дивиться кадри',
  merge: 'Зводимо однакові машини',
  review: 'Перевіряємо спірні кадри',
  photo: 'Шукаємо машину за фото'
}
/** Етапи, де рахунок іде на штуки, а не на відсотки. */
const COUNTED: AnalysisStage[] = ['vision', 'review']

const SENSITIVITY: { value: string; label: string }[] = [
  { value: '16', label: 'Менше сцен' },
  { value: '10', label: 'Звичайна' },
  { value: '6', label: 'Більше сцен' }
]

function Progress({ run }: { run: AnalysisRun }): ReactNode {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!run.waitUntil) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [run.waitUntil])
  const stage = run.stage!
  const share = run.total ? run.done / run.total : null
  const wait = run.waitUntil ? Math.max(0, Math.ceil((run.waitUntil - now) / 1000)) : null
  return (
    <div className="border-line rounded-lg border px-4 py-3">
      <div className="flex items-center gap-3">
        <LoaderCircle size={15} className="text-muted shrink-0 animate-spin" aria-hidden />
        <p aria-live="polite" className="min-w-0 flex-1 truncate tabular-nums">
          {t(STAGES[stage])}
          {share !== null && <span className="text-muted">{' · '}{COUNTED.includes(stage) ? `${run.done}/${run.total}` : `${Math.round(share * 100)}%`}</span>}
          {wait !== null && <span className="text-warn">{' · '}{t('пауза через ліміт, ще {0} с', wait)}</span>}
        </p>
        <Button icon={Square} className="h-7" onClick={() => void attempt(() => api.stopAnalysis())}>{t('Зупинити')}</Button>
      </div>
      <div className="bg-raised mt-2.5 h-1 overflow-hidden rounded-full">
        <div className={`bg-fg h-full rounded-full transition-[width] ${share === null ? 'w-full animate-pulse' : ''}`} style={share === null ? undefined : { width: `${share * 100}%` }} />
      </div>
    </div>
  )
}

function Problem({ run, onSetup, onContinue, resumable }: { run: AnalysisRun; onSetup: () => void; onContinue: () => void; resumable: boolean }): ReactNode {
  const { kind, message } = run.problem!
  return (
    <div role="alert" className="border-bad/30 bg-bad/10 flex flex-wrap items-center gap-3 rounded-lg border px-4 py-3">
      <p className="min-w-60 flex-1 select-text">{message}</p>
      {(kind === 'key' || kind === 'region' || kind === 'model') && <Button icon={KeyRound} onClick={onSetup}>{t('Змінити ключ або сервіс')}</Button>}
      {kind !== 'key' && <Button icon={RefreshCw} onClick={onContinue}>{resumable ? t('Продовжити розбір') : t('Спробувати ще раз')}</Button>}
    </div>
  )
}

function StartCard({ source, analysis, onStart }: { source: Source; analysis: Analysis | null; onStart: (fresh: boolean) => void }): ReactNode {
  const { review, sensitivity } = useStartOptions()
  const duration = source.meta?.durationSec ?? null
  const left = analysis ? analysis.sheets - analysis.doneSheets.length + 1 + (review ? 4 : 0) : duration === null ? null : estimateRequests(duration, review)
  const resumable = analysis !== null && !analysis.finished
  return (
    <div className="border-line rounded-lg border p-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Button kind="primary" icon={ScanSearch} onClick={() => onStart(false)}>{resumable ? t('Продовжити розбір') : t('Розібрати відео')}</Button>
        <p className="text-muted min-w-52 flex-1 text-xs">
          {resumable && <span className="tabular-nums">{t('Готово сіток: {0} з {1}', analysis.doneSheets.length, analysis.sheets)}{' · '}</span>}
          {left !== null && <span className="tabular-nums">{t('приблизно {0} запитів', left)}</span>}
        </p>
      </div>
      <div className="mt-4 grid grid-cols-[1fr_180px] items-start gap-5">
        <Toggle
          label={t('Подвійна перевірка спірних кадрів')}
          hint={t('Ще кілька запитів: великі кадри схожих машин і кандидатів у топ.')}
          checked={review}
          onChange={(value) => setStartOption('aiReview', value ? '1' : '0')}
        />
        <Select label={t('Чутливість до зміни сцен')} value={sensitivity} options={SENSITIVITY} disabled={resumable} onChange={(value) => setStartOption('aiSensitivity', value)} />
      </div>
      <p className="text-faint mt-3 text-xs">{t('На безкоштовному тарифі краще не розбирати особисті відео: кадри йдуть у хмару сервісу.')}</p>
    </div>
  )
}

/** Вибір запам'ятовується між відео. */
const startOptions = new EventTarget()
function setStartOption(key: 'aiReview' | 'aiSensitivity', value: string): void {
  localStorage.setItem(key, value)
  startOptions.dispatchEvent(new Event('change'))
}
const readOptions = (): { review: boolean; sensitivity: string } => ({
  review: localStorage.getItem('aiReview') !== '0',
  sensitivity: SENSITIVITY.find((s) => s.value === localStorage.getItem('aiSensitivity'))?.value ?? String(DEFAULT_PARAMS.sceneThreshold)
})
function useStartOptions(): ReturnType<typeof readOptions> {
  const [value, setValue] = useState(readOptions)
  useEffect(() => {
    const update = (): void => setValue(readOptions())
    startOptions.addEventListener('change', update)
    return () => startOptions.removeEventListener('change', update)
  }, [])
  return value
}

export function AiPanel({ project, source }: { project: Project; source: Source }): ReactNode {
  const { videoId } = source
  const ai = useStore((s) => s.ai)
  const analysis = useStore((s) => (videoId ? s.analyses[videoId] : null))
  const run = useStore((s) => (videoId ? s.analysisRuns[videoId] : undefined))
  const [setup, setSetup] = useState(false)
  useEffect(() => {
    if (videoId) void attempt(() => loadAnalysis(videoId))
  }, [videoId])

  if (!videoId) return <p className="border-line text-faint rounded-lg border border-dashed px-4 py-10 text-center">{t('Вставте посилання, і ШІ знайде у відео моменти з машинами')}</p>
  // Диск відповідає за мить: порожнє місце краще за блимання стартової картки.
  if (analysis === undefined) return <div className="h-24" />

  const connected = ai.main !== null
  const account = ai.accounts.find((a) => a.provider === ai.main)
  const running = Boolean(run?.stage)
  const resumable = Boolean(analysis && !analysis.finished)
  const start = (fresh: boolean): void => {
    const { review, sensitivity } = readOptions()
    // Продовжувати можна лише з тією ж чутливістю, інакше сцени довелося б шукати знову.
    const sceneThreshold = !fresh && analysis ? analysis.params.sceneThreshold : Number(sensitivity)
    void attempt(() => api.startAnalysis(project.id, source.id, { review, sceneThreshold }, fresh))
  }
  const remove = (): void =>
    openModal({
      type: 'confirm',
      title: t('Видалити розбір цього відео?'),
      body: t('Зникнуть знайдені кадри й групи машин. Кліпи та таймкоди залишаться. Новий розбір знову витратить запити.'),
      actions: [
        {
          label: t('Видалити'),
          kind: 'danger',
          run: async () => {
            await api.clearAnalysis(videoId)
            useStore.setState((s) => ({ analyses: { ...s.analyses, [videoId]: null }, analysisRuns: Object.fromEntries(Object.entries(s.analysisRuns).filter(([id]) => id !== videoId)) }))
          }
        }
      ]
    })

  return (
    <div className="space-y-3">
      {!connected && !analysis && <AiWizard onDone={() => setSetup(false)} />}
      {(connected || analysis) && (
        <div className="flex items-center gap-2.5">
          <span className={`size-1.5 shrink-0 rounded-full ${connected ? 'bg-ok' : 'bg-line-strong'}`} aria-hidden />
          <p className="min-w-0 flex-1 truncate text-xs">
            {connected ? <span className="text-ok">{t('Готово до розбору')}</span> : <span className="text-muted">{t('Ключ не підключено')}</span>}
            {account && <span className="text-faint">{` · ${providerName(account.provider)} · ${account.models[0]}`}</span>}
          </p>
          {analysis?.finished && !running && connected && <Button kind="ghost" icon={RefreshCw} className="h-7 text-xs" onClick={() => start(true)}>{t('Розібрати заново')}</Button>}
          {analysis && !running && <IconButton icon={Trash2} label={t('Видалити розбір')} onClick={remove} />}
          <IconButton icon={Settings2} label={t('Ключ і сервіси ШІ')} aria-expanded={setup} className={setup ? 'bg-hover text-fg' : ''} onClick={() => setSetup(!setup)} />
        </div>
      )}
      {setup && (connected ? <AiAccountsPanel onDone={() => setSetup(false)} /> : analysis && <AiWizard onDone={() => setSetup(false)} />)}
      {running && <Progress run={run!} />}
      {!running && run?.problem && <Problem run={run} resumable={resumable} onSetup={() => setSetup(true)} onContinue={() => start(false)} />}
      {connected && !running && !run?.problem && !analysis?.finished && <StartCard source={source} analysis={analysis} onStart={start} />}
      <div className="bg-card sticky -top-5 z-20 py-2 empty:hidden">
        <PlayerPanel compact project={project} source={source} error={null} onRetry={() => {}} />
      </div>
      {analysis?.shots.some((s) => s.verdict) && <AiResults key={videoId} project={project} source={source} analysis={analysis} running={running} />}
    </div>
  )
}
