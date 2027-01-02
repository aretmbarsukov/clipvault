import { t, type TextKey } from '@shared/i18n'
import { Check, CircleHelp, Ellipsis, ImagePlus, Layers, ListPlus, Plus, RotateCcw, Tag, Volume2, X } from 'lucide-react'
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { keyframeUrl, type Analysis, type Shot, type ShotType } from '@shared/ai'
import { carKey, DEFAULT_FILTER, filterMoments, groupCars, isUsable, loudShots, momentLines, type CarGroup, type Filter, type Moment, type Preset } from '@shared/ai-filter'
import { appendLines } from '@shared/timecode-tools'
import { formatTime } from '@shared/timecodes'
import type { Project, Source } from '@shared/types'
import { api } from '../../lib/api'
import { attempt, editTimecodes, toast } from '../../store'
import { playMoment } from '../player/PlayerPanel'
import { Button, IconButton, Menu, Modal, Toggle } from '../ui'

const PRESETS: { value: Preset; label: TextKey; hint: TextKey }[] = [
  { value: 'all', label: 'Усі машини', hint: 'Усі кадри з машинами без розмов' },
  { value: 'hype', label: 'Агресивний едіт', hint: 'Короткі динамічні плани з балом від 7' },
  { value: 'beauty', label: 'Естетика / B-roll', hint: 'Якісні кадри машин без людей і балачок' },
  { value: 'exhaust', label: 'Звук вихлопу', hint: 'Перегазовки й сцени, помітно гучніші за решту відео' },
  { value: 'top', label: 'Топ моментів', hint: 'Найсильніші кадри без повторів' }
]
const TYPES: Record<ShotType, TextKey> = {
  drift_action: 'дрифт',
  rolling: 'їзда',
  exhaust_rev: 'вихлоп',
  static_beauty: 'статика',
  detail_closeup: 'деталь',
  interior: 'салон',
  talking_vlog: 'влог',
  other: 'інше'
}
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

const sound = (shot: Shot): string =>
  shot.isSilent
    ? t('без звуку')
    : [
        t('гучність {0} dB, пік {1} dB', shot.loudnessDb, shot.peakDb),
        shot.lowBandRatio === null ? null : t('низи мотора {0}%', Math.round(shot.lowBandRatio * 100))
      ].filter(Boolean).join(', ')

const Card = memo(function Card({
  videoId,
  moment,
  loud,
  groups,
  onPlay,
  onAdd,
  onAssign
}: {
  videoId: string
  moment: Moment
  loud: boolean
  groups: CarGroup[]
  onPlay: (moment: Moment) => void
  onAdd: (moment: Moment) => void
  onAssign: (moment: Moment, target: { key: string } | 'new' | null) => void
}): ReactNode {
  const { best, car, shots } = moment
  const { verdict } = best
  const review = shots.some((s) => s.review === 'doubt') ? 'doubt' : best.review
  const manual = shots.some((s) => s.manualKey !== null)
  const title = !verdict ? (best.blank ? t('Порожній кадр') : t('Не розпізнано')) : verdict.isTalkingOrVlog ? t('Влог') : (car?.label ?? t('Без машини'))
  return (
    <li className="border-line bg-bg group relative scroll-mt-[calc(26vh+11rem)] scroll-mb-3 rounded-lg border">
      <button
        type="button"
        onClick={({ currentTarget }) => {
          onPlay(moment)
          // Плеєр відкривається над картками й зсуває їх, тож повертаємо натиснуту на екран.
          setTimeout(() => currentTarget.parentElement?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 100)
        }}
        title={[sound(best), t('рух {0}', best.motionScore)].join(' · ')}
        className="block w-full text-left"
      >
        <span className="bg-raised relative block aspect-video overflow-hidden rounded-t-lg">
          {best.keyframes > 0 && <img src={keyframeUrl(videoId, best.id, Math.floor((best.keyframes - 1) / 2))} alt="" loading="lazy" className="size-full object-contain" />}
          <span className="absolute bottom-1.5 left-1.5 rounded bg-black/75 px-1.5 text-[11px] tabular-nums">
            {formatTime(Math.floor(moment.startMs / 1000) * 1000)}{' · '}{t('{0} с', ((moment.endMs - moment.startMs) / 1000).toFixed(1))}
          </span>
          <span className="absolute top-1.5 left-1.5 flex gap-1">
            {loud && (
              <span className="bg-warn flex items-center gap-1 rounded px-1.5 text-[11px] font-medium text-black">
                <Volume2 size={11} aria-hidden />
                {verdict?.shotType === 'exhaust_rev' ? t('вихлоп') : t('гучно')}
              </span>
            )}
            {shots.length > 1 && (
              <span className="flex items-center gap-1 rounded bg-black/75 px-1.5 text-[11px] tabular-nums">
                <Layers size={11} aria-hidden />
                {shots.length}
              </span>
            )}
          </span>
          {verdict && <span className={`absolute right-1.5 bottom-1.5 rounded px-1.5 text-[11px] font-semibold tabular-nums ${verdict.hypeScore >= 7 ? 'bg-fg text-bg' : 'bg-black/75'}`}>{verdict.hypeScore}</span>}
        </span>
        <span className="block px-2.5 pt-2 pb-2.5">
          <span className="flex items-center gap-1.5 pr-14">
            <span className="truncate font-medium">{title}</span>
            {manual && <Tag size={12} className="text-muted shrink-0" aria-label={t('Групу вибрано вручну')} />}
          </span>
          <span className="text-faint mt-0.5 flex items-center gap-1.5 text-xs">
            {review === 'confirmed' && <Check size={12} className="text-ok shrink-0" aria-label={t('підтверджено')} />}
            {review === 'doubt' && <CircleHelp size={12} className="text-warn shrink-0" aria-label={t('варто глянути')} />}
            <span className="truncate">{verdict ? [t(TYPES[verdict.shotType]), verdict.shortNote].filter(Boolean).join(' · ') : t('ШІ не дав відповіді')}</span>
          </span>
        </span>
      </button>
      <span className="absolute right-1 bottom-7.5 flex">
        <IconButton icon={Plus} label={t('Додати цей момент')} onClick={() => onAdd(moment)} />
        <Menu
          trigger={(toggle, open) => <IconButton icon={Ellipsis} label={t('Змінити групу')} aria-haspopup="menu" aria-expanded={open} onClick={toggle} />}
          items={[
            ...groups.slice(0, 10).map((g) => ({ label: g.label, checked: g.key === car?.key, onSelect: () => onAssign(moment, { key: g.key }) })),
            { label: t('Інша машина…'), icon: Tag, onSelect: () => onAssign(moment, 'new') },
            ...(manual ? [{ label: t('Повернути відповідь ШІ'), icon: RotateCcw, onSelect: () => onAssign(moment, null) }] : [])
          ]}
        />
      </span>
    </li>
  )
})

function NewGroup({ onSave, onClose }: { onSave: (label: string) => void; onClose: () => void }): ReactNode {
  const [label, setLabel] = useState('')
  return (
    <Modal
      title={t('Інша машина')}
      onClose={onClose}
      width={380}
      footer={<Button kind="primary" disabled={!label.trim()} onClick={() => onSave(label)}>{t('Зберегти')}</Button>}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault()
          if (label.trim()) onSave(label)
        }}
      >
        <input autoFocus value={label} maxLength={60} placeholder="BMW M4 F82" aria-label={t('Назва машини')} onChange={(event) => setLabel(event.target.value)} className="field" />
      </form>
    </Modal>
  )
}

export function AiResults({ project, source, analysis, running }: { project: Project; source: Source; analysis: Analysis; running: boolean }): ReactNode {
  const { videoId } = analysis
  const [filter, setFilter] = useState<Filter>(() => memory.get(videoId) ?? DEFAULT_FILTER)
  const [limit, setLimit] = useState(PAGE)
  const [tuning, setTuning] = useState(false)
  const [searching, setSearching] = useState(false)
  const [renaming, setRenaming] = useState<Moment | null>(null)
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

  // Групу могли об'єднати з іншою, поки вона була вибрана.
  useEffect(() => {
    if (!['all', 'multi', 'rejected'].includes(filter.car) && !groups.some((g) => g.key === filter.car)) change({ car: 'all' })
  })

  const actions = useRef({ add: (_: Moment[]) => {}, play: (_: Moment) => {}, assign: (_: Moment, __: { key: string } | 'new' | null) => {} })
  actions.current = {
    add: (list) => {
      const lines = momentLines(analysis, list, source.timecodes)
      if (!lines.length) return toast(t('Ці моменти вже є в списку кліпів'), 'info')
      void editTimecodes(project.id, source, (text) => appendLines(text, lines)).then((ok) => ok && toast(t('Додано в список кліпів: {0}', lines.length)))
    },
    play: (moment) => playMoment(source, moment.startMs / 1000, moment.endMs / 1000),
    assign: (moment, target) => (target === 'new' ? setRenaming(moment) : void attempt(() => api.assignShots(videoId, moment.shots.map((s) => s.id), target)))
  }
  // Сталі функції: інакше кожен рух повзунка перемальовував би сотні карток.
  const handlers = useMemo(
    () => ({
      onPlay: (moment: Moment) => actions.current.play(moment),
      onAdd: (moment: Moment) => actions.current.add([moment]),
      onAssign: (moment: Moment, target: { key: string } | 'new' | null) => actions.current.assign(moment, target)
    }),
    []
  )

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
        <div className="bg-raised flex flex-wrap items-center gap-x-5 gap-y-2 rounded-lg px-3 py-2.5">
          <Button kind="primary" icon={ListPlus} disabled={!moments.length} onClick={() => actions.current.add(moments)}>{t('Додати відфільтровані в список кліпів ({0})', moments.length)}</Button>
          <Toggle
            label={t('Розкладати по підпапках за моделлю машини')}
            checked={project.options.carFolders}
            onChange={(carFolders) => void attempt(() => api.updateOptions(project.id, { carFolders }))}
          />
        </div>
      )}

      {moments.length ? (
        <ul aria-label={t('Знайдені моменти')} className="grid grid-cols-[repeat(auto-fill,minmax(210px,1fr))] gap-3">
          {moments.slice(0, limit).map((moment) => (
            <Card key={moment.id} videoId={videoId} moment={moment} loud={moment.shots.some((s) => loud.has(s.id)) && carKey(analysis, moment.best) !== null} groups={groups} {...handlers} />
          ))}
        </ul>
      ) : (
        <p className="text-faint py-6 text-center">{running ? t('Кадри з’являться тут, щойно ШІ їх перегляне') : t('Нічого не підходить. Спробуйте інший пресет або послабте фільтри.')}</p>
      )}
      {moments.length > limit && <Button className="w-full" onClick={() => setLimit(limit + PAGE * 2)}>{t('Показати ще {0}', moments.length - limit)}</Button>}
      {renaming && (
        <NewGroup
          onClose={() => setRenaming(null)}
          onSave={(label) => {
            void attempt(() => api.assignShots(videoId, renaming.shots.map((s) => s.id), { label }))
            setRenaming(null)
          }}
        />
      )}
    </div>
  )
}
