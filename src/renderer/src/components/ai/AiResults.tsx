import { t, type TextKey } from '@shared/i18n'
import { Clapperboard, ImagePlus, Undo2, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Analysis, Cut, Mark } from '@shared/ai'
import { DEFAULT_FILTER, filterMoments, groupCars, isUsable, loudShots, type Filter, type Moment, type Preset } from '@shared/ai-filter'
import { buildCut, soundBadge } from '@shared/cut'
import { formatTime } from '@shared/timecodes'
import type { Source } from '@shared/types'
import { api } from '../../lib/api'
import { useUndoKey } from '../../lib/keys'
import { attempt, toast, useStore } from '../../store'
import { playMoment } from '../player/PlayerPanel'
import { Button, Toggle } from '../ui'
import { CarPicker } from './CarPicker'
import { ClipCard, type CardActions } from './ClipCard'
import { WhyPanel } from './WhyPanel'

const PRESETS: { value: Preset; label: TextKey; hint: TextKey }[] = [
  { value: 'all', label: 'Усі машини', hint: 'Усі кадри з машинами без розмов' },
  { value: 'hype', label: 'Агресивний едіт', hint: 'Короткі динамічні плани з балом від 7' },
  { value: 'beauty', label: 'Естетика / B-roll', hint: 'Якісні кадри машин без людей і балачок' },
  { value: 'exhaust', label: 'Звук вихлопу', hint: 'Перегазовки й сцени, помітно гучніші за решту відео' },
  { value: 'top', label: 'Топ моментів', hint: 'Найсильніші кадри без повторів' }
]
const PAGE = 60

/** Фільтри переживають перемикання вкладок. */
const memory = new Map<string, Filter>()

const chip = (active: boolean): string =>
  `flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs transition-colors ${active ? 'border-fg bg-fg text-bg' : 'border-line text-muted hover:border-line-strong hover:text-fg'}`

function Range({ label, value, min, max, step = 1, text, onChange }: { label: string; value: number; min: number; max: number; step?: number; text: string; onChange: (value: number) => void }): ReactNode {
  return (
    <label className="block">
      <span className="text-muted mb-1 flex justify-between text-xs">
        {label}
        <span className="text-fg tabular-nums">{text}</span>
      </span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(event) => onChange(Number(event.target.value))} className="h-5 w-full cursor-pointer accent-[#fafafa]" />
    </label>
  )
}

const titleOf = (moment: Moment): string => {
  const { verdict, blank } = moment.best
  if (!verdict) return blank ? t('Порожній кадр') : t('Не розпізнано')
  return moment.car?.label ?? (verdict.isTalkingOrVlog ? t('Влог') : t('Без машини'))
}

export function AiResults({ source, analysis, running }: { source: Source; analysis: Analysis; running: boolean }): ReactNode {
  const { videoId } = analysis
  const [filter, setFilter] = useState<Filter>(() => memory.get(videoId) ?? DEFAULT_FILTER)
  const [limit, setLimit] = useState(PAGE)
  const [tuning, setTuning] = useState(false)
  const [searching, setSearching] = useState(false)
  const [picking, setPicking] = useState<Moment | null>(null)
  const [why, setWhy] = useState<number[] | null>(null)
  const list = useRef<HTMLUListElement>(null)
  const change = (patch: Partial<Filter>): void => {
    const next = { ...filter, ...patch }
    memory.set(videoId, next)
    setFilter(next)
    setLimit(PAGE)
  }

  const groups = useMemo(() => groupCars(analysis), [analysis])
  const loud = useMemo(() => loudShots(analysis), [analysis])
  const moments = useMemo(() => filterMoments(analysis, filter), [analysis, filter])
  const usable = useMemo(() => analysis.shots.filter(isUsable), [analysis])
  const multi = usable.filter((s) => s.verdict!.carCount > 1).length
  // Поки розбір іде, ще не переглянуті кадри не є відсіяними.
  const rejected = analysis.shots.filter((s) => !isUsable(s) && (s.verdict || s.blank || analysis.finished)).length
  const totalMs = moments.reduce((sum, m) => sum + m.endMs - m.startMs, 0)
  const isRejected = filter.car === 'rejected'
  const inCut = analysis.cut?.clips.length ?? 0

  // Групу могли об'єднати з іншою, поки вона була вибрана.
  useEffect(() => {
    if (!['all', 'multi', 'rejected'].includes(filter.car) && !groups.some((g) => g.key === filter.car)) change({ car: 'all' })
  })

  const openReview = (cut: Cut): Promise<boolean> =>
    attempt(async () => {
      await api.setCut(videoId, cut)
      useStore.setState({ openCut: source.id })
    })
  const latest = {
    play: (moment: Moment) => playMoment(source, moment.startMs / 1000, moment.endMs / 1000),
    mark: (moment: Moment, kind: Mark['kind'] | null) => attempt(() => api.markShots(videoId, moment.shots.map((s) => s.id), kind && { kind, reason: null })),
    drop: (moment: Moment) => {
      setWhy(moment.shots.map((s) => s.id))
      void latest.mark(moment, 'dropped')
    },
    add: (moment: Moment) => {
      const { cut } = analysis
      const [clip] = buildCut([moment], cut).clips
      if (!clip || cut?.clips.some((c) => c.id === clip.id)) return toast(t('Цей момент уже в нарізці'), 'info')
      const clips = [...(cut?.clips ?? []), clip]
      void attempt(() => api.setCut(videoId, { clips, trims: cut?.trims ?? {}, approved: null }), t('Додано в нарізку. Кліпів у ній: {0}', clips.length))
    }
  }
  const current = useRef({ ...latest, moments })
  current.current = { ...latest, moments }
  const actions = useMemo<CardActions>(() => {
    const own = (action: (moment: Moment) => void) => (id: string): void => {
      const moment = current.current.moments.find((m) => m.id === id)
      if (moment) action(moment)
    }
    return {
      play: own((moment) => {
        current.current.play(moment)
        // Плеєр відкривається над картками й зсуває їх, тож повертаємо натиснуту на екран.
        setTimeout(() => list.current?.querySelector(`[data-moment="${CSS.escape(moment.id)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 100)
      }),
      top: own((moment) => void current.current.mark(moment, moment.shots.some((s) => s.mark?.kind === 'top') ? null : 'top')),
      drop: own((moment) => current.current.drop(moment)),
      restore: own((moment) => void current.current.mark(moment, 'kept')),
      car: own(setPicking),
      add: own((moment) => current.current.add(moment))
    }
  }, [])
  const undo = (): void => {
    setWhy(null)
    void attempt(async () => {
      if (!(await api.undoEdit(videoId))) toast(t('Більше нічого скасовувати'), 'info')
    })
  }
  useUndoKey(undo)

  const findByPhoto = async (): Promise<void> => {
    setSearching(true)
    await attempt(async () => {
      const match = await api.findCarByPhoto(videoId)
      if (!match) return
      if (match.key) change({ car: match.key, shotIds: null, text: '' })
      else if (match.shotIds.length) change({ car: 'all', shotIds: match.shotIds, text: '' })
      else return toast([t('Такої машини у відео не знайдено'), match.note].filter(Boolean).join('. '), 'info')
      toast([t('Знайдено машину з фото'), match.note].filter(Boolean).join(': '))
    })
    setSearching(false)
  }

  if (!usable.length && !running && !isRejected) {
    return (
      <div className="border-line rounded-lg border border-dashed px-4 py-8 text-center">
        <p>{t('Машин у цьому відео не знайдено')}</p>
        <Button className="mt-3" onClick={() => change({ car: 'rejected' })}>{t('Показати відсіяні кадри ({0})', rejected)}</Button>
      </div>
    )
  }

  return (
    <div className="space-y-3">
      <div role="group" aria-label={t('Пресети')} className="flex flex-wrap gap-1.5">
        {PRESETS.map(({ value, label, hint }) => (
          <button key={value} type="button" title={t(hint)} aria-pressed={filter.preset === value && !isRejected} onClick={() => change({ preset: value, ...(isRejected ? { car: 'all' } : {}) })} className={`h-8 rounded-md border px-3 transition-colors ${filter.preset === value && !isRejected ? 'bg-hover border-line-strong text-fg' : 'border-line text-muted hover:text-fg'}`}>
            {t(label)}
          </button>
        ))}
        {filter.preset === 'top' && !isRejected && (
          <label className="text-muted ml-1 flex items-center gap-2 text-xs tabular-nums">
            <input type="range" min={5} max={30} step={5} value={filter.topN} aria-label={t('Скільки моментів')} onChange={(event) => change({ topN: Number(event.target.value) })} className="w-28 cursor-pointer accent-[#fafafa]" />
            {filter.topN}
          </label>
        )}
      </div>

      <div role="group" aria-label={t('Машини')} className="flex flex-wrap gap-1.5">
        <button type="button" aria-pressed={filter.car === 'all'} onClick={() => change({ car: 'all', shotIds: null })} className={chip(filter.car === 'all' && !filter.shotIds)}>{t('Усі авто')} <span className="tabular-nums opacity-60">{usable.length}</span></button>
        {groups.map((group) => (
          <button key={group.key} type="button" aria-pressed={filter.car === group.key} onClick={() => change({ car: filter.car === group.key ? 'all' : group.key, shotIds: null })} className={chip(filter.car === group.key)}>
            {group.label}
            <span className="tabular-nums opacity-60">{group.count} · {formatTime(Math.round(group.durationMs / 1000) * 1000)}</span>
          </button>
        ))}
        {multi > 0 && <button type="button" aria-pressed={filter.car === 'multi'} onClick={() => change({ car: 'multi', shotIds: null })} className={chip(filter.car === 'multi')}>{t('Кілька авто')} <span className="tabular-nums opacity-60">{multi}</span></button>}
        {rejected > 0 && <button type="button" aria-pressed={isRejected} onClick={() => change({ car: 'rejected', shotIds: null })} className={chip(isRejected)}>{t('Влог / відсіяне')} <span className="tabular-nums opacity-60">{rejected}</span></button>}
        {filter.shotIds && (
          <button type="button" aria-label={t('Скинути пошук за фото')} onClick={() => change({ shotIds: null })} className={chip(true)}>
            {t('За фото')}
            <X size={12} aria-hidden />
          </button>
        )}
      </div>

      {!isRejected && (
        <div className="flex flex-wrap items-center gap-2">
          <input value={filter.text} placeholder={t('Лише одна машина, наприклад: чорна F82')} aria-label={t('Пошук машини')} onChange={(event) => change({ text: event.target.value })} className="field min-w-52 flex-1" />
          <Button icon={ImagePlus} disabled={running || searching} title={t('Додайте 1–3 фото машини, і ШІ знайде її у відео. Це один запит.')} onClick={() => void findByPhoto()}>{t('Знайти за фото')}</Button>
          <Button aria-expanded={tuning} onClick={() => setTuning(!tuning)}>{t('Точніше')}</Button>
        </div>
      )}
      {tuning && !isRejected && (
        <div className="border-line grid grid-cols-2 gap-x-6 gap-y-4 rounded-lg border p-4">
          <Range label={t('Мінімальна тривалість')} value={filter.minSec} min={0} max={10} step={0.5} text={t('{0} с', filter.minSec)} onChange={(minSec) => change({ minSec })} />
          <Range label={t('Максимальна тривалість')} value={filter.maxSec ?? 31} min={1} max={31} text={filter.maxSec === null ? t('без меж') : t('{0} с', filter.maxSec)} onChange={(value) => change({ maxSec: value > 30 ? null : value })} />
          <Range label={t('Мінімальний бал')} value={filter.minHype} min={1} max={10} text={String(filter.minHype)} onChange={(minHype) => change({ minHype })} />
          <Range label={t('Відступ від меж сцени')} value={filter.padMs} min={0} max={500} step={50} text={t('{0} с', filter.padMs / 1000)} onChange={(padMs) => change({ padMs })} />
          <Toggle label={t('Лише 1 машина в кадрі')} checked={filter.singleCar} onChange={(singleCar) => change({ singleCar })} />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
        <p className="text-muted min-w-36 flex-1 tabular-nums">{t('Знайдено: {0} · {1}', moments.length, formatTime(Math.round(totalMs / 1000) * 1000))}</p>
        {!isRejected && <Toggle label={t('Об’єднувати сусідні кадри однієї машини')} checked={filter.join} onChange={(join) => change({ join })} />}
      </div>
      {!isRejected && (
        <div className="bg-raised flex flex-wrap items-center gap-2 rounded-lg px-3 py-2.5">
          <Button kind="primary" icon={Clapperboard} disabled={!moments.length} onClick={() => void openReview(buildCut(moments, analysis.cut))}>{t('Перегляд і відбір ({0})', moments.length)}</Button>
          {inCut > 0 && <Button icon={Undo2} onClick={() => useStore.setState({ openCut: source.id })}>{t('Повернутися до нарізки ({0})', inCut)}</Button>}
          <span className="text-faint min-w-40 flex-1 text-xs">{t('Нічого не качається, доки ви не затвердите нарізку')}</span>
        </div>
      )}

      {moments.length ? (
        <ul ref={list} aria-label={t('Знайдені моменти')} className="grid grid-cols-[repeat(auto-fill,minmax(210px,1fr))] gap-3">
          {moments.slice(0, limit).map((moment) => (
            <ClipCard
              key={moment.id}
              id={moment.id}
              videoId={videoId}
              best={moment.best}
              count={moment.shots.length}
              startMs={moment.startMs}
              endMs={moment.endMs}
              title={titleOf(moment)}
              mark={moment.best.mark}
              sound={soundBadge(moment.best, loud.has(moment.best.id))}
              doubt={moment.shots.some((s) => s.review === 'doubt')}
              manual={moment.shots.some((s) => s.manualKey !== null)}
              rejected={isRejected}
              actions={actions}
            />
          ))}
        </ul>
      ) : (
        <p className="text-faint py-6 text-center">{running ? t('Кадри з’являться тут, щойно ШІ їх перегляне') : t('Нічого не підходить. Спробуйте інший пресет або послабте фільтри.')}</p>
      )}
      {moments.length > limit && <Button className="w-full" onClick={() => setLimit(limit + PAGE * 2)}>{t('Показати ще {0}', moments.length - limit)}</Button>}
      {why && <WhyPanel videoId={videoId} shotIds={why} onUndo={undo} onClose={() => setWhy(null)} />}
      {picking && <CarPicker analysis={analysis} shotIds={picking.shots.map((s) => s.id)} current={picking.car?.key ?? null} onClose={() => setPicking(null)} />}
    </div>
  )
}
