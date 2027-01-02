import { t, type TextKey } from '@shared/i18n'
import { Brain, KeyRound, LoaderCircle, RefreshCw, ScanSearch, Settings2, Square, Target, Trash2, X } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { DEFAULT_PARAMS, estimateRequests, proxyUrl, type Analysis, type AnalysisRun, type AnalysisStage, type Calibration, type EvalScore } from '@shared/ai'
import type { Project, Source } from '@shared/types'
import { api } from '../../lib/api'
import { formatBytes } from '../../lib/format'
import { attempt, loadAnalysis, openModal, useStore } from '../../store'
import { PlayerPanel } from '../player/PlayerPanel'
import { Button, IconButton, Select, Toggle } from '../ui'
import { AiResults } from './AiResults'
import { AiReview } from './AiReview'
import { AiAccountsPanel, AiWizard, providerName } from './AiSetup'

const STAGES: Record<AnalysisStage, TextKey> = {
  proxy: 'Завантажуємо легку копію 480p',
  scenes: 'Шукаємо сцени, рух і гучні моменти',
  frames: 'Готуємо кадри',
  vision: 'ШІ дивиться кадри',
  merge: 'Зводимо однакові машини',
  review: 'Перевіряємо спірні кадри',
  photo: 'Шукаємо машину за фото',
  calibrate: 'Звіряємо відповіді ШІ з вашими оцінками'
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

function Problem({ run, onSetup, onContinue, resumable }: { run: AnalysisRun; onSetup: () => void; onContinue: (() => void) | null; resumable: boolean }): ReactNode {
  const { kind, message } = run.problem!
  return (
    <div role="alert" className="border-bad/30 bg-bad/10 flex flex-wrap items-center gap-3 rounded-lg border px-4 py-3">
      <p className="min-w-60 flex-1 select-text">{message}</p>
      {(kind === 'key' || kind === 'region' || kind === 'model') && <Button icon={KeyRound} onClick={onSetup}>{t('Змінити ключ або сервіс')}</Button>}
      {kind !== 'key' && onContinue && <Button icon={RefreshCw} onClick={onContinue}>{resumable ? t('Продовжити розбір') : t('Спробувати ще раз')}</Button>}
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

const METRICS: { key: keyof EvalScore; label: TextKey; better: 1 | -1 }[] = [
  { key: 'missed', label: 'Пропущено вдалих кадрів', better: -1 },
  { key: 'junk', label: 'Зайвого сміття й влогу', better: -1 },
  { key: 'cars', label: 'Машини визначено правильно', better: 1 }
]

/** Наскільки відповіді ШІ з вашими підказками ближчі до ваших оцінок, ніж були. */
function CalibrationResult({ result, onClose }: { result: Calibration; onClose: () => void }): ReactNode {
  const percent = (value: number | null): string => (value === null ? '–' : `${value}%`)
  return (
    <div className="border-line rounded-lg border px-4 py-3">
      <div className="flex items-start gap-3">
        <p className="flex-1 font-medium">{t('Калібрування: перевірено ваших кадрів {0}', result.shots)}</p>
        <IconButton icon={X} label={t('Закрити')} className="-mt-1 -mr-2" onClick={onClose} />
      </div>
      <table className="mt-1.5 w-full max-w-110 text-left tabular-nums">
        <thead className="text-faint text-xs">
          <tr>
            <th className="font-normal" />
            <th className="w-20 font-normal">{t('Було')}</th>
            <th className="w-20 font-normal">{t('Стало')}</th>
          </tr>
        </thead>
        <tbody>
          {METRICS.map(({ key, label, better }) => {
            const [before, after] = [result.before[key], result.after[key]]
            const change = before === null || after === null ? 0 : Math.sign(after - before) * better
            return (
              <tr key={key}>
                <th className="text-muted py-0.5 font-normal">{t(label)}</th>
                <td>{percent(before)}</td>
                <td className={change > 0 ? 'text-ok' : change < 0 ? 'text-bad' : ''}>{percent(after)}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <p className="text-faint mt-2 text-xs">{t('Відповіді на ці самі кадри ШІ не підказували. Щоб застосувати навчене до всього відео, натисніть «Розібрати заново».')}</p>
    </div>
  )
}

/** Що ШІ вже знає про смак користувача і скільки місця займає легка копія. */
function MemoryRow({ analysis, connected, running, onCalibrated }: { analysis: Analysis; connected: boolean; running: boolean; onCalibrated: (result: Calibration) => void }): ReactNode {
  const { enabled, rules, examples } = useStore((s) => s.memory)
  const { videoId, proxy } = analysis
  const calibrate = (): void => void attempt(async () => onCalibrated(await api.calibrate(videoId)))
  return (
    <div className="flex flex-wrap items-center gap-x-1 gap-y-1 text-xs">
      <Button kind="ghost" icon={Brain} className="-ml-2 h-7 px-2 text-xs" onClick={() => openModal({ type: 'aiMemory' })}>
        {enabled ? t('Моя пам’ять AI: правил {0}, виправлень {1}', rules.filter((r) => r.enabled).length, examples.length) : t('Моя пам’ять AI вимкнена')}
      </Button>
      {connected && analysis.finished && (
        <Button kind="ghost" icon={Target} disabled={running} className="h-7 px-2 text-xs" title={t('1–2 запити: ШІ ще раз дивиться кадри, які ви оцінили, і видно, чи став він точнішим')} onClick={calibrate}>{t('Калібрувати на цьому відео')}</Button>
      )}
      {proxy && (
        <span className="text-faint ml-auto flex items-center tabular-nums">
          {t('Легка копія: {0}', formatBytes(proxy.bytes))}
          <IconButton icon={Trash2} label={t('Видалити легку копію')} disabled={running} onClick={() => void attempt(() => api.dropProxy(videoId))} />
        </span>
      )}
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
  const [calibration, setCalibration] = useState<Calibration | null>(null)
  const reviewOpen = useStore((s) => s.openCut === source.id)
  useEffect(() => {
    setCalibration(null)
    if (videoId) void attempt(() => loadAnalysis(videoId))
  }, [videoId])

  if (!videoId) return <p className="border-line text-faint rounded-lg border border-dashed px-4 py-10 text-center">{t('Вставте посилання, і ШІ знайде у відео моменти з машинами')}</p>
  // Диск відповідає за мить: порожнє місце краще за блимання стартової картки.
  if (analysis === undefined) return <div className="h-24" />

  const connected = ai.main !== null
  const account = ai.accounts.find((a) => a.provider === ai.main)
  const running = Boolean(run?.stage)
  const resumable = Boolean(analysis && !analysis.finished)
  const progress = running && <Progress run={run!} />
  // Розбір уже завершено: повторювати немає чого, помилка стосується пошуку за фото, калібрування чи копії.
  const problem = !running && run?.problem && (
    <Problem run={run} resumable={resumable} onSetup={() => setSetup(true)} onContinue={analysis?.finished ? null : () => start(false)} />
  )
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
      body: t('Зникнуть знайдені кадри, групи машин, нарізка й легка копія. Кліпи та таймкоди залишаться. Новий розбір знову витратить запити.'),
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

  if (reviewOpen && analysis?.cut?.clips.length) {
    return (
      <div className="space-y-3">
        {progress}
        {problem}
        <AiReview key={videoId} project={project} source={source} analysis={analysis} running={running} />
      </div>
    )
  }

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
      {progress}
      {problem}
      {connected && !running && !run?.problem && !analysis?.finished && <StartCard source={source} analysis={analysis} onStart={start} />}
      {analysis?.shots.some((s) => s.verdict) && <MemoryRow analysis={analysis} connected={connected} running={running} onCalibrated={setCalibration} />}
      {calibration && <CalibrationResult result={calibration} onClose={() => setCalibration(null)} />}
      <div className="bg-card sticky -top-5 z-20 py-2 empty:hidden">
        <PlayerPanel compact project={project} source={source} error={null} file={analysis?.proxy ? proxyUrl(videoId) : null} onRetry={() => {}} />
      </div>
      {analysis?.shots.some((s) => s.verdict) && <AiResults key={videoId} source={source} analysis={analysis} running={running} />}
    </div>
  )
}
