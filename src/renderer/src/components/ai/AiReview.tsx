import { t } from '@shared/i18n'
import { ArrowLeft, Check, Clapperboard, Download, LayoutGrid, LoaderCircle, Pause, Play, RotateCcw, SkipBack, SkipForward, Tag, ThumbsUp, Undo2, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { proxyUrl, type Analysis, type Mark } from '@shared/ai'
import { cutItems, cutSummary, isDropped, trimmed, type CutItem, type CutSort } from '@shared/cut'
import { formatClock, formatTime } from '@shared/timecodes'
import type { Project, Source } from '@shared/types'
import { api } from '../../lib/api'
import { formatSeconds } from '../../lib/format'
import { usePlayerKeys, useUndoKey } from '../../lib/keys'
import { CONTEXT_MS, Reel, type Deck, type ReelState } from '../../lib/reel'
import { attempt, toast, useStore } from '../../store'
import { useSound, Volume } from '../player/Volume'
import { Button, IconButton, Toggle } from '../ui'
import { CarPicker } from './CarPicker'
import { ClipCard, posterUrl, type CardActions } from './ClipCard'
import { ClipTrack } from './ClipTrack'
import { WhyPanel } from './WhyPanel'

type View = 'reel' | 'grid'
/** Крок клавіш [ і ]. */
const NUDGE_MS = 500
/** Після зсуву кінця вмикаємо останню секунду, щоб одразу почути новий край. */
const TAIL_MS = 1000

/** Без копії на диску грати нічого, але вибір кліпу й відбір за кадрами працюють. */
const silentDeck = (): Deck => ({ currentTime: 0, ended: false, paused: true, play: () => Promise.resolve(), pause: () => {} })

const titleOf = (item: CutItem): string => item.car?.label ?? t('Без машини')
const seconds = (ms: number): string => t('{0} с', formatSeconds(ms / 1000))
const clock = (ms: number): string => formatTime(Math.round(ms / 1000) * 1000)

/** Вибраний кліп переживає перемикання вкладок. */
const lastClip = new Map<string, string>()

export function AiReview({ project, source, analysis, running }: { project: Project; source: Source; analysis: Analysis; running: boolean }): ReactNode {
  const { videoId, durationMs } = analysis
  const file = analysis.proxy?.file ?? null
  const root = useRef<HTMLDivElement>(null)
  const strip = useRef<HTMLUListElement>(null)
  const decks = [useRef<HTMLVideoElement>(null), useRef<HTMLVideoElement>(null)] as const
  const [reel, setReel] = useState<Reel | null>(null)
  const [state, setState] = useState<ReelState>({ id: null, deck: 0, playing: false, auto: false })
  const [view, setView] = useState<View>(() => (localStorage.getItem('aiReviewView') === 'grid' ? 'grid' : 'reel'))
  const [sort, setSort] = useState<CutSort>('time')
  const [context, setContext] = useState(false)
  const [sound, changeSound] = useSound()
  const [broken, setBroken] = useState(false)
  const [why, setWhy] = useState<number[] | null>(null)
  const [picking, setPicking] = useState<string | null>(null)
  const blocked = useStore((s) => s.modal !== null || s.player !== null)
  const canPlay = file !== null && !broken

  const items = useMemo(() => cutItems(analysis, sort), [analysis, sort])
  const kept = useMemo(() => items.filter((item) => !isDropped(item)), [items])
  const { totalMs } = cutSummary(items)
  const current = items.find((item) => item.id === state.id) ?? null

  // Двоє плеєрів разом змішали б звук, тож звичайний закривається.
  useEffect(() => {
    useStore.setState({ reviewing: source.id, player: null })
    root.current?.scrollIntoView({ block: 'start' })
    return () => useStore.setState((s) => (s.reviewing === source.id ? { reviewing: null } : {}))
  }, [source.id])

  useEffect(() => {
    setBroken(false)
    const created = new Reel([decks[0].current ?? silentDeck(), decks[1].current ?? silentDeck()], setState)
    setReel(created)
    let frame = 0
    const tick = (): void => {
      created.tick()
      frame = requestAnimationFrame(tick)
    }
    tick()
    // У згорнутому вікні кадрів немає, а зупинитися на кінці кліпу все одно треба.
    const timer = setInterval(() => created.tick(), 250)
    return () => {
      cancelAnimationFrame(frame)
      clearInterval(timer)
      created.pause()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file])
  useEffect(() => {
    if (!reel) return
    reel.setItems(items, durationMs)
    const first = items.find((i) => i.id === lastClip.get(videoId)) ?? kept[0] ?? items[0]
    if (reel.state().id === null && first) reel.select(first.id, false)
  }, [reel, items, kept, durationMs, videoId])
  useEffect(() => reel?.setContext(context ? CONTEXT_MS : 0), [reel, context])
  useEffect(() => {
    if (blocked || picking) reel?.pause()
  }, [reel, blocked, picking])
  useEffect(() => {
    for (const { current: video } of decks) if (video) Object.assign(video, sound)
  })
  useEffect(() => {
    if (!state.id) return
    lastClip.set(videoId, state.id)
    strip.current?.querySelector('[data-active]')?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' })
  }, [state.id, videoId, view])

  const byId = (id: string | null): CutItem | null => items.find((item) => item.id === id) ?? null
  const select = (id: string, play = true): void => {
    useStore.setState({ player: null })
    reel?.select(id, play && canPlay)
  }
  const mark = (item: CutItem, value: Mark | null): Promise<boolean> => attempt(() => api.markShots(videoId, item.shotIds, value))
  const keep = (item: CutItem): void => {
    // «Топ» уже означає, що кліп лишається.
    if (item.mark?.kind !== 'top' && item.mark?.kind !== 'kept') void mark(item, { kind: 'kept', reason: null })
  }
  const drop = (item: CutItem): void => {
    if (!isDropped(item)) void mark(item, { kind: 'dropped', reason: null })
    setWhy(item.shotIds)
    if (item.id === state.id && !reel?.step(1)) reel?.pause()
  }
  const top = (item: CutItem): void => void mark(item, item.mark?.kind === 'top' ? null : { kind: 'top', reason: null })
  const undo = (): void => {
    setWhy(null)
    void attempt(async () => {
      const shotIds = await api.undoEdit(videoId)
      if (!shotIds) return toast(t('Більше нічого скасовувати'), 'info')
      const item = items.find((i) => i.shotIds.some((id) => shotIds.includes(id)))
      if (item) select(item.id, state.playing)
    })
  }
  const trim = (item: CutItem, edge: 'start' | 'end', toMs: number): void => {
    const range = trimmed(item, edge, toMs, durationMs)
    if (!range) return
    void attempt(() => api.trimClip(videoId, item.id, range.startMs, range.endMs))
    reel?.seek(edge === 'start' ? range.startMs : Math.max(range.startMs, range.endMs - TAIL_MS))
  }
  const nudge = (edge: 'start' | 'end', delta: number): void => {
    if (current) trim(current, edge, (edge === 'start' ? current.startMs : current.endMs) + delta)
  }
  const playAll = (): void => {
    useStore.setState({ player: null })
    reel?.playAll()
  }

  usePlayerKeys((shift): Record<string, () => void> => {
    if (!reel || useStore.getState().player) return {}
    const step = (direction: 1 | -1) => (): void => void reel.step(direction)
    const own = (action: (item: CutItem) => void) => (): void => void (current && action(current))
    const remove = own(drop)
    return {
      ...(canPlay ? { Space: () => reel.toggle() } : {}),
      KeyK: own((item) => {
        keep(item)
        if (!reel.step(1)) toast(t('Це останній кліп нарізки'), 'info')
      }),
      KeyX: remove,
      Delete: remove,
      KeyJ: step(-1),
      ArrowLeft: step(-1),
      KeyL: step(1),
      ArrowRight: step(1),
      BracketLeft: () => nudge('start', shift ? NUDGE_MS : -NUDGE_MS),
      BracketRight: () => nudge('end', shift ? -NUDGE_MS : NUDGE_MS),
      KeyM: own((item) => setPicking(item.id)),
      KeyT: own(top)
    }
  })
  useUndoKey(undo)

  const latest = useRef({ select, top, drop, mark, byId })
  latest.current = { select, top, drop, mark, byId }
  const actions = useMemo<CardActions>(() => {
    const own = (action: (item: CutItem) => void) => (id: string): void => {
      const item = latest.current.byId(id)
      if (item) action(item)
    }
    return {
      play: (id) => latest.current.select(id),
      top: own((item) => latest.current.top(item)),
      drop: own((item) => latest.current.drop(item)),
      restore: own((item) => void latest.current.mark(item, { kind: 'kept', reason: null })),
      car: setPicking
    }
  }, [])

  const position = current ? kept.indexOf(current) + 1 : 0
  const vertical = analysis.vertical
  const picked = byId(picking)
  const edgeButtons = (edge: 'start' | 'end', name: string): ReactNode => (
    <span className={`flex shrink-0 items-center gap-1 text-xs ${edge === 'end' ? 'ml-auto' : ''}`}>
      <span className="text-muted tabular-nums" title={name}>{current ? formatClock((edge === 'start' ? current.startMs : current.endMs) / 1000) : ''}</span>
      {[-NUDGE_MS, NUDGE_MS].map((delta) => (
        <button
          key={delta}
          type="button"
          disabled={!current}
          aria-label={`${name} ${delta > 0 ? '+' : '−'}0.5`}
          title={`${name} ${delta > 0 ? '+' : '−'}0.5`}
          onClick={() => nudge(edge, delta)}
          className="border-line text-muted enabled:hover:bg-hover enabled:hover:text-fg h-8 rounded-md border px-1.5 tabular-nums transition-colors disabled:opacity-40"
        >
          {delta > 0 ? '+' : '−'}0.5
        </button>
      ))}
    </span>
  )

  // За машинами кліпи вже стоять поруч, лишається розрізати список на межах груп.
  const groups = items.reduce<CutItem[][]>((all, item) => {
    const last = all.at(-1)
    if (last && (sort !== 'car' || last[0]!.car?.key === item.car?.key)) last.push(item)
    else all.push([item])
    return all
  }, [])
  const stage = (
    <div className={`relative flex items-center justify-center overflow-hidden rounded-lg bg-black ${view === 'reel' ? 'h-[clamp(170px,calc(100vh-470px),640px)]' : 'h-[clamp(150px,27vh,300px)]'}`}>
      {file ? (
        decks.map((ref, i) => (
          <video
            key={`${file}-${i}`}
            ref={ref}
            src={proxyUrl(videoId)}
            preload="auto"
            playsInline
            onClick={() => reel?.toggle()}
            onError={() => setBroken(true)}
            className={`absolute inset-0 size-full ${state.deck === i && canPlay ? '' : 'invisible'}`}
          />
        ))
      ) : (
        current && <img src={posterUrl(videoId, current.best)} alt="" className="size-full object-contain opacity-35" />
      )}
      {!canPlay && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/50 px-6 text-center">
          {running ? (
            <LoaderCircle size={26} strokeWidth={1.5} className="animate-spin" aria-label={t('Завантажуємо легку копію')} />
          ) : (
            <>
              <p>{broken ? t('Легка копія не відкривається') : t('Легкої копії вже немає на диску')}</p>
              <Button
                icon={Download}
                onClick={() => {
                  setBroken(false)
                  void attempt(async () => {
                    if (broken) await api.dropProxy(videoId)
                    await api.fetchProxy(project.id, source.id)
                  })
                }}
              >{t('Завантажити знову')}</Button>
              <p className="text-faint text-xs">{t('Без запитів до ШІ. Відбирати за кадрами можна й без неї.')}</p>
            </>
          )}
        </div>
      )}
      {current && (
        <p className="pointer-events-none absolute top-2 left-2 flex max-w-[calc(100%-1rem)] flex-wrap items-center gap-x-2 rounded-md bg-black/75 px-2.5 py-1 text-xs tabular-nums" aria-live="polite">
          <span className="font-semibold">{position ? t('Кліп {0} / {1}', position, kept.length) : t('Викинуто')}</span>
          <span>{titleOf(current)}</span>
          {current.best.verdict && <span className={current.best.verdict.hypeScore >= 7 ? 'text-warn' : ''}>{t('Hype {0}/10', current.best.verdict.hypeScore)}</span>}
          <span>{seconds(current.endMs - current.startMs)}</span>
          <span className="text-muted">{t('нарізка {0}', clock(totalMs))}</span>
        </p>
      )}
    </div>
  )
  const controls = current && reel && (
    <div className="min-w-0 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {edgeButtons('start', t('Початок'))}
        {/* У сітці місця менше, тож шкала займає власний рядок. */}
        <span className={`flex min-w-40 flex-1 ${view === 'grid' ? 'order-first basis-full' : ''}`}>
          <ClipTrack key={current.id} clip={current} reel={reel} durationMs={durationMs} playable={canPlay} onTrim={(edge, toMs) => trim(current, edge, toMs)} />
        </span>
        {edgeButtons('end', t('Кінець'))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex">
          <IconButton icon={SkipBack} label={t('Попередній кліп (J)')} className="size-8" onClick={() => reel.step(-1)} />
          <IconButton icon={state.playing ? Pause : Play} label={state.playing ? t('Пауза') : t('Відтворити')} disabled={!canPlay} className="size-8" onClick={() => reel.toggle()} />
          <IconButton icon={SkipForward} label={t('Наступний кліп (L)')} className="size-8" onClick={() => reel.step(1)} />
        </span>
        {isDropped(current) ? (
          <Button icon={RotateCcw} onClick={() => actions.restore(current.id)}>{t('Повернути')}</Button>
        ) : (
          <>
            <Button icon={Check} title="K" className={current.mark ? 'text-ok' : ''} onClick={() => { keep(current); reel.step(1) }}>{t('Залишити')}</Button>
            <Button icon={X} title="X" onClick={() => drop(current)}>{t('Викинути')}</Button>
          </>
        )}
        <IconButton icon={ThumbsUp} label={t('Топ')} aria-pressed={current.mark?.kind === 'top'} className={`size-8 ${current.mark?.kind === 'top' ? 'text-ok' : ''}`} onClick={() => top(current)} />
        <IconButton icon={Tag} label={t('Змінити машину')} className="size-8" onClick={() => setPicking(current.id)} />
        <span className="ml-auto flex items-center gap-3">
          <Toggle label={t('Із запасом ±3 с')} checked={context} onChange={setContext} />
          {view === 'reel' && <Volume sound={sound} onChange={changeSound} />}
        </span>
      </div>
    </div>
  )

  return (
    <div ref={root} className="scroll-mt-3 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button kind="ghost" icon={ArrowLeft} className="-ml-2" onClick={() => useStore.setState({ openCut: null })}>{t('Кадри')}</Button>
        <div role="tablist" aria-label={t('Вигляд нарізки')} className="bg-bg border-line flex rounded-md border p-0.5">
          {([['reel', t('Чорновий ролик'), Clapperboard], ['grid', t('Сітка кліпів'), LayoutGrid]] as const).map(([value, label, Icon]) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={view === value}
              onClick={() => {
                setView(value)
                localStorage.setItem('aiReviewView', value)
              }}
              className={`flex h-6.5 items-center gap-1.5 rounded px-3 text-xs transition-colors ${view === value ? 'bg-hover text-fg' : 'text-muted hover:text-fg'}`}
            >
              <Icon size={13} aria-hidden />
              {label}
            </button>
          ))}
        </div>
        <select value={sort} aria-label={t('Порядок кліпів')} title={t('Порядок кліпів')} className="field h-8 w-auto cursor-pointer py-0 pr-1.5 pl-2" onChange={(event) => { setSort(event.target.value as CutSort); event.target.blur() }}>
          <option value="time" className="bg-raised">{t('Як у відео')}</option>
          <option value="hype" className="bg-raised">{t('Спершу найсильніші')}</option>
          <option value="car" className="bg-raised">{t('По машинах')}</option>
        </select>
        <span className="ml-auto flex gap-2">
          <Button icon={Undo2} title="Ctrl+Z" onClick={undo}>{t('Скасувати')}</Button>
          <Button kind="primary" icon={Play} disabled={!canPlay || !kept.length} onClick={playAll}>{t('Прогнати всю нарізку підряд')}</Button>
        </span>
      </div>

      <div className={view === 'reel' ? 'space-y-2.5' : 'bg-card sticky -top-5 z-20 grid grid-cols-[minmax(240px,38%)_1fr] items-center gap-4 py-2.5'}>
        {stage}
        {controls}
      </div>

      {view === 'reel' ? (
        <>
          <ul ref={strip} aria-label={t('Кліпи нарізки')} className="flex gap-1.5 overflow-x-auto pb-1.5">
            {items.map((item) => (
              <li key={item.id} data-active={item.id === state.id || undefined} className="shrink-0">
                <button
                  type="button"
                  aria-current={item.id === state.id || undefined}
                  title={`${titleOf(item)} · ${clock(item.startMs)}`}
                  onClick={() => select(item.id)}
                  className={`bg-raised relative block overflow-hidden rounded-md border-2 ${vertical ? 'h-16 w-10' : 'h-12 w-20'} ${item.id === state.id ? 'border-fg' : 'border-transparent'} ${isDropped(item) ? 'opacity-30' : ''}`}
                >
                  <img src={posterUrl(videoId, item.best)} alt="" loading="lazy" className="size-full object-cover" />
                  {item.mark?.kind === 'top' && <ThumbsUp size={11} className="text-ok absolute top-1 right-1" aria-label={t('Топ')} />}
                  {isDropped(item) && <X size={22} className="absolute inset-0 m-auto" aria-label={t('Викинуто')} />}
                </button>
              </li>
            ))}
          </ul>
          <p className="text-faint text-xs">{t('Пробіл: пауза · K: залишити · X: викинути · J / L: кліпи · [ ]: межі на 0,5 с · M: машина · T: топ · Ctrl+Z: скасувати')}</p>
        </>
      ) : (
        groups.map((group) => (
          <section key={sort === 'car' ? (group[0]!.car?.key ?? '') : 'all'} className="space-y-2">
            {sort === 'car' && (
              <h3 className="flex items-baseline gap-2 font-medium">
                {titleOf(group[0]!)}
                <span className="text-faint text-xs font-normal tabular-nums">{group.filter((i) => !isDropped(i)).length} · {clock(cutSummary(group).totalMs)}</span>
              </h3>
            )}
            <ul aria-label={t('Кліпи нарізки')} className="grid grid-cols-[repeat(auto-fill,minmax(190px,1fr))] gap-3">
              {group.map((item) => (
                <ClipCard
                  key={item.id}
                  id={item.id}
                  videoId={videoId}
                  best={item.best}
                  count={item.shots.length}
                  startMs={item.startMs}
                  endMs={item.endMs}
                  title={titleOf(item)}
                  mark={item.mark}
                  sound={item.sound}
                  doubt={item.shots.some((s) => s.review === 'doubt')}
                  manual={item.shots.some((s) => s.manualKey !== null)}
                  active={item.id === state.id}
                  actions={actions}
                />
              ))}
            </ul>
          </section>
        ))
      )}
      {why && <WhyPanel videoId={videoId} shotIds={why} onUndo={undo} onClose={() => setWhy(null)} />}
      {picked && <CarPicker analysis={analysis} shotIds={picked.shotIds} current={picked.car?.key ?? null} onClose={() => setPicking(null)} />}
    </div>
  )
}
