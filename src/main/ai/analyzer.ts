import { mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ANALYSIS_VERSION, type Analysis, type AnalysisParams, type AnalysisRun, type AnalysisStage, type Calibration, type Cut, type Mark, type MemoryExample, type PhotoMatch, type Shot, type Verdict } from '@shared/ai'
import { evaluate, expectedFrom } from '@shared/ai-eval'
import { carKey, DEFAULT_FILTER, filterMoments, groupCars, isUsable, resolveKey } from '@shared/ai-filter'
import { locale, t } from '@shared/i18n'
import { MIN_CLIP_MS } from '@shared/cut'
import type { AppEvent, CookiesBrowser, LogLine, Settings } from '@shared/types'
import { watchUrl } from '@shared/youtube'
import { renameWithRetry, writeFileAtomic } from '../json-file'
import { buildProbeArgs, createProgressReader, parseProbe } from '../services/ffmpeg'
import { Job, JobCancelled } from '../services/job'
import type { RunOptions } from '../services/process'
import { buildProxyArgs, explainError, explainFfmpegError, isProgressLine, parseProgress } from '../services/ytdlp'
import { ffmpegCommand, ffprobeCommand, ytDlpCommand } from '../tools'
import { badgeText, gridFor, renderBadges } from './badges'
import { duplicates } from './cars'
import type { AiClient } from './client'
import type { MemoryStore } from './memory'
import { agrees, lesson, mergePrompt, photoPrompt, reviewLabel, reviewPrompt, sheetPrompt, type Tile } from './prompts'
import { AiError, type Credentials, type VisionRequest } from './providers'
import { AUDIO_FILES, buildAnalyzeArgs, buildShots, frameTimes, LIGHT_FILE, MOTION_FILE, planSheets } from './scenes'
import { applyMerges, type Merge, MERGE_SCHEMA, parseMerges, parsePhotoMatch, parseVerdicts, PHOTO_SCHEMA, slug, VERDICT_SCHEMA } from './schema'
import { buildKeyframeArgs, buildPhotoArgs, buildSheetArgs } from './sheets'

const KEEP = 20
const FRAMES_PER_RUN = 12
const REVIEW_BATCH = 8
const REVIEW_LIMIT = 32
const REVIEW_TOP = 12
const SURE = 0.75
const MAX_UNDO = 100
/** Менше позначок дали б випадкові відсотки. */
export const MIN_MARKED = 6

interface Deps {
  dir: string
  settings: () => Settings
  client: AiClient
  credentials: (role: 'main' | 'second') => Promise<Credentials>
  memory: MemoryStore
  /** Зменшений JPEG у base64 для пам'яті правок. */
  thumb: (path: string) => Promise<string | null>
  emit: (event: AppEvent) => void
  log: (line: LogLine) => void
}

/** Стан до правки: лише те, чого вона торкнулася. */
interface Undo {
  cut?: Cut | null
  shots: Map<number, Pick<Shot, 'mark' | 'manualKey'>>
  examples: MemoryExample[]
}

export interface StartInput {
  videoId: string
  cookies: CookiesBrowser
  params: AnalysisParams
  /** Перепитати ШІ про все відео. Рішення людини й легка копія лишаються. */
  fresh: boolean
}

interface Active {
  videoId: string
  job: Job
  abort: AbortController
  result: Promise<void>
}

class VideoError extends Error {}

/** Розбір одного відео за раз. Кожен крок зберігається, тож перерваний розбір можна продовжити. */
export class Analyzer {
  private active: Active | null = null
  private readonly cache = new Map<string, Analysis>()
  private readonly states = new Map<string, AnalysisRun>()
  private readonly history = new Map<string, Undo[]>()
  private writing: Promise<void> = Promise.resolve()
  private editing: Promise<unknown> = Promise.resolve()

  constructor(private readonly deps: Deps) {}

  private folder(videoId: string): string {
    if (!/^[\w-]{11}$/.test(videoId)) throw new Error(t('Некоректне відео'))
    return join(this.deps.dir, videoId)
  }

  private temp(videoId: string): string {
    return join(this.folder(videoId), 'tmp')
  }

  keyframePath(videoId: string, shotId: number, index: number): string | null {
    return Number.isInteger(shotId) && Number.isInteger(index) ? join(this.folder(videoId), `kf_${shotId}_${index}.jpg`) : null
  }

  /** Шлях до легкої копії. Розбір уже в пам'яті: без нього інтерфейс цієї адреси не знає. */
  proxyPath(videoId: string): string | null {
    const file = this.cache.get(videoId)?.proxy?.file
    return file ? join(this.folder(videoId), file) : null
  }

  /** Копія на диску, навіть якщо сам розбір ще не відкривали. */
  async proxyFile(videoId: string): Promise<string | null> {
    const proxy = await this.findProxy(videoId)
    return proxy && join(this.folder(videoId), proxy.file)
  }

  private async findProxy(videoId: string): Promise<{ file: string; bytes: number } | null> {
    const names = await readdir(this.folder(videoId)).catch(() => [])
    const file = names.find((name) => name.startsWith(`ai_proxy_${videoId}.`) && !name.endsWith('.part'))
    const info = file && (await stat(join(this.folder(videoId), file)).catch(() => null))
    return file && info ? { file, bytes: info.size } : null
  }

  runs(): AnalysisRun[] {
    return [...this.states.values()]
  }

  /** Завершується разом із поточним розбором. */
  async settled(): Promise<void> {
    await this.active?.result
  }

  /** Усі правки людини вже на диску. */
  async flush(): Promise<void> {
    await this.editing.catch(() => {})
    await this.writing
  }

  async load(videoId: string): Promise<Analysis | null> {
    const cached = this.cache.get(videoId)
    if (cached) return cached
    const path = join(this.folder(videoId), 'analysis.json')
    try {
      const data = JSON.parse(await readFile(path, 'utf8')) as Analysis
      // Старий формат тихо забуваємо: його однаково довелося б рахувати заново.
      if (data.version !== ANALYSIS_VERSION || data.videoId !== videoId || !Array.isArray(data.shots)) return null
      // Розбори з 1.6 не мають позначок, нарізки й копії.
      const analysis: Analysis = { ...data, cut: data.cut ?? null, proxy: await this.findProxy(videoId), shots: data.shots.map((s) => ({ ...s, mark: s.mark ?? null })) }
      // Поки читали файл, інший виклик міг уже щось змінити.
      return this.cache.get(videoId) ?? (this.cache.set(videoId, analysis), analysis)
    } catch {
      return null
    }
  }

  private async save(analysis: Analysis): Promise<void> {
    // Дані вже показано, навіть якщо запис на диск зараз не вдасться.
    this.cache.set(analysis.videoId, analysis)
    this.deps.emit({ type: 'analysis', analysis })
    // По черзі: розбір і правки людини пишуть той самий файл одночасно.
    const write = this.writing.then(async () => {
      const latest = this.cache.get(analysis.videoId)
      if (latest) await writeFileAtomic(join(this.folder(latest.videoId), 'analysis.json'), JSON.stringify(latest))
    })
    this.writing = write.catch(() => {})
    await write
  }

  /** Змінює найсвіжіший стан: поки модель думала, людина могла щось позначити. */
  private async update(videoId: string, change: (analysis: Analysis) => Analysis): Promise<Analysis> {
    const current = await this.load(videoId)
    if (!current) throw new Error(t('Розбір цього відео не знайдено'))
    const next = change(current)
    await this.save(next)
    return next
  }

  private report(videoId: string, patch: Partial<AnalysisRun>): void {
    const run: AnalysisRun = { ...(this.states.get(videoId) ?? { videoId, stage: null, done: 0, total: 0, waitUntil: null, problem: null }), ...patch }
    this.states.set(videoId, run)
    this.deps.emit({ type: 'analysisRun', run })
  }

  private stage(videoId: string, stage: AnalysisStage, done = 0, total = 0): void {
    this.report(videoId, { stage, done, total, waitUntil: null, problem: null })
  }

  /** Показує, що робота не зависла, а чекає на хвилинний ліміт. */
  waiting(until: number | null): void {
    if (this.active) this.report(this.active.videoId, { waitUntil: until })
  }

  private info(text: string): void {
    this.deps.log({ text: `▸ [${t('ШІ')}] ${text}`, transient: false })
  }

  async start(input: StartInput): Promise<void> {
    if (this.active) {
      if (this.active.videoId === input.videoId) return
      throw new Error(t('Зараз розбирається інше відео. Дочекайтеся або зупиніть його'))
    }
    this.folder(input.videoId)
    await this.run(input.videoId, (active) => this.analyze(active, input))
  }

  /** Запускає роботу й не чекає на неї: перебіг іде подіями. */
  private async run(videoId: string, work: (active: Active) => Promise<void>): Promise<void> {
    const active: Active = { videoId, job: new Job(), abort: new AbortController(), result: Promise.resolve() }
    this.active = active
    active.result = work(active)
      .then(
        () => this.report(videoId, { stage: null, waitUntil: null, problem: null }),
        (error: unknown) => {
          const stopped = active.abort.signal.aborted || error instanceof JobCancelled
          const problem = stopped ? null : this.explain(error)
          this.info(problem ? t('Помилка: {0}', problem.message) : t('Розбір зупинено'))
          this.report(videoId, { stage: null, waitUntil: null, problem })
        }
      )
      .finally(async () => {
        await rm(this.temp(videoId), { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch(() => {})
        if (this.active === active) this.active = null
      })
  }

  private explain(error: unknown): NonNullable<AnalysisRun['problem']> {
    const message = error instanceof Error ? error.message : String(error)
    if (error instanceof VideoError) return { kind: 'video', message }
    if (!(error instanceof AiError)) return { kind: 'other', message }
    if (error.kind === 'quota') {
      const time = error.retryAt && new Date(error.retryAt).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })
      return { kind: 'quota', message: time ? t('Безкоштовний ліміт на сьогодні вичерпано. Він оновиться о {0}, зроблене збережено', time) : message }
    }
    if (error.kind === 'minute') return { kind: 'busy', message: t('Сервіс ШІ просить зачекати кілька хвилин. Зроблене збережено') }
    return { kind: error.kind === 'format' ? 'model' : error.kind, message }
  }

  async stop(): Promise<void> {
    const active = this.active
    if (!active) return
    active.abort.abort()
    await active.job.cancel()
    await active.result
  }

  async clear(videoId: string): Promise<void> {
    if (this.active?.videoId === videoId) await this.stop()
    await this.flush()
    this.cache.delete(videoId)
    this.states.delete(videoId)
    this.history.delete(videoId)
    await rm(this.folder(videoId), { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
  }

  /** Прибирає залишки після аварійного завершення та найстаріші розбори. Копії, які ще не затвердили, не чіпає. */
  async prune(): Promise<void> {
    const names = (await readdir(this.deps.dir).catch(() => [])).filter((name) => /^[\w-]{11}$/.test(name) && name !== this.active?.videoId)
    for (const name of names) await rm(this.temp(name), { recursive: true, force: true }).catch(() => {})
    const dated = await Promise.all(names.map(async (name) => ({ name, time: (await stat(join(this.deps.dir, name, 'analysis.json')).catch(() => null))?.mtimeMs ?? 0 })))
    for (const [index, { name, time }] of dated.sort((a, b) => b.time - a.time).entries()) {
      if (time && (index < KEEP || (await this.findProxy(name)))) continue
      this.cache.delete(name)
      await rm(this.folder(name), { recursive: true, force: true }).catch(() => {})
    }
  }

  // ---------- Легка копія ----------

  /** Завантажує копію знову. Запитів до ШІ не робить. */
  async fetchProxy(videoId: string, cookies: CookiesBrowser): Promise<void> {
    if (this.active) throw new Error(t('Дочекайтеся завершення розбору'))
    if (!(await this.load(videoId))) throw new Error(t('Розбір цього відео не знайдено'))
    await this.run(videoId, async (active) => {
      const proxy = await this.download(active, cookies)
      await this.update(videoId, (a) => ({ ...a, proxy }))
    })
  }

  async dropProxy(videoId: string): Promise<void> {
    const proxy = await this.findProxy(videoId)
    if (proxy) await rm(join(this.folder(videoId), proxy.file), { force: true, maxRetries: 10, retryDelay: 150 })
    if ((await this.load(videoId))?.proxy) await this.update(videoId, (a) => ({ ...a, proxy: null }))
  }

  private async proxies(): Promise<{ videoId: string; bytes: number }[]> {
    const names = (await readdir(this.deps.dir).catch(() => [])).filter((name) => /^[\w-]{11}$/.test(name))
    const found = await Promise.all(names.map(async (videoId) => ({ videoId, bytes: (await this.findProxy(videoId))?.bytes ?? 0 })))
    return found.filter((item) => item.bytes > 0)
  }

  async storage(): Promise<{ videos: number; bytes: number }> {
    const found = await this.proxies()
    return { videos: found.length, bytes: found.reduce((sum, item) => sum + item.bytes, 0) }
  }

  async clearProxies(): Promise<void> {
    for (const { videoId } of await this.proxies()) if (videoId !== this.active?.videoId) await this.dropProxy(videoId)
  }

  /** Копію можна прибрати, щойно кожен затверджений кліп лежить на диску. */
  async release(videoId: string, downloaded: ReadonlySet<string>): Promise<void> {
    const approved = (await this.load(videoId))?.cut?.approved
    if (approved?.length && approved.every((id) => downloaded.has(id))) await this.dropProxy(videoId)
  }

  // ---------- Правки людини ----------

  /** Правки йдуть строго одна за одною, інакше «Скасувати» могло б випередити запис прикладу. */
  private edit<T>(videoId: string, work: (analysis: Analysis) => Promise<T>): Promise<T> {
    const result = this.editing.then(async () => {
      const analysis = await this.load(videoId)
      if (!analysis) throw new Error(t('Розбір цього відео не знайдено'))
      return work(analysis)
    })
    this.editing = result.catch(() => {})
    return result
  }

  private remember(analysis: Analysis, shotIds: number[], cut?: Cut | null): void {
    const own = new Set(shotIds.flatMap((id) => [exampleId(analysis.videoId, id, 'mark'), exampleId(analysis.videoId, id, 'car')]))
    const entry: Undo = {
      shots: new Map(analysis.shots.filter((s) => shotIds.includes(s.id)).map(({ id, mark, manualKey }) => [id, { mark, manualKey }])),
      examples: this.deps.memory.state().examples.filter((e) => own.has(e.id)),
      ...(cut === undefined ? {} : { cut })
    }
    this.history.set(analysis.videoId, [...(this.history.get(analysis.videoId) ?? []), entry].slice(-MAX_UNDO))
  }

  private async learn(analysis: Analysis, shotIds: number[], type: 'mark' | 'car', kind: MemoryExample['kind'] | null, over: Partial<MemoryExample> = {}): Promise<void> {
    const { memory, thumb } = this.deps
    memory.remove(shotIds.map((id) => exampleId(analysis.videoId, id, type)))
    // З об'єднаного відрізка досить одного прикладу.
    const lead = analysis.shots.filter((s) => shotIds.includes(s.id) && s.verdict).sort((a, b) => b.verdict!.hypeScore - a.verdict!.hypeScore)[0]
    if (!kind || !lead || !memory.state().enabled) return
    const verdict = lead.verdict!
    const frame = lead.keyframes ? this.keyframePath(analysis.videoId, lead.id, Math.floor((lead.keyframes - 1) / 2)) : null
    memory.put({
      id: exampleId(analysis.videoId, lead.id, type),
      at: Date.now(),
      videoId: analysis.videoId,
      shotId: lead.id,
      kind,
      reason: null,
      aiCar: verdict.primaryCar ? verdict.primaryCar.makeModelGuess || verdict.primaryCar.label : '',
      shotType: verdict.shotType,
      angle: verdict.angle,
      hypeScore: verdict.hypeScore,
      note: verdict.shortNote,
      car: '',
      crop: frame && (await thumb(frame).catch(() => null)),
      ...over
    })
  }

  /** Залишити, похвалити чи викинути кадр. Оцінка й причина стають прикладом для наступних розборів. */
  mark(videoId: string, shotIds: number[], mark: Mark | null): Promise<void> {
    return this.edit(videoId, async (analysis) => {
      const touched = analysis.shots.filter((s) => shotIds.includes(s.id))
      if (!touched.length) return
      // Причину дописують після викидання: для «Скасувати» це одна дія.
      const onlyReason = mark?.kind === 'dropped' && touched.every((s) => s.mark?.kind === 'dropped')
      if (!onlyReason) this.remember(analysis, shotIds)
      const next = await this.update(videoId, (a) => ({ ...a, cut: reopened(a.cut), shots: a.shots.map((s) => (shotIds.includes(s.id) ? { ...s, mark } : s)) }))
      const kind = mark?.kind === 'top' ? 'top' : mark?.kind === 'dropped' && mark.reason ? 'dropped' : null
      await this.learn(next, shotIds, 'mark', kind, { reason: mark?.reason ?? null })
    })
  }

  assign(videoId: string, shotIds: number[], target: { key: string } | { label: string } | null): Promise<void> {
    return this.edit(videoId, async (analysis) => {
      let { cars } = analysis
      let key: string | null = null
      if (target && 'key' in target) {
        key = resolveKey(analysis.aliases, target.key)
        if (!cars.some((c) => c.key === key)) throw new Error(t('Розбір цього відео не знайдено'))
      } else if (target) {
        const label = target.label.replace(/\s+/g, ' ').trim().slice(0, 60)
        if (!slug(label)) throw new Error(t('Впишіть назву машини'))
        const existing = cars.find((c) => c.label.toLowerCase() === label.toLowerCase())
        key = existing?.key ?? `manual_${slug(label)}`
        if (!existing) cars = [...cars, { key, label, model: label, color: '' }]
      }
      this.remember(analysis, shotIds)
      const next = await this.update(videoId, (a) => ({ ...a, cars, shots: a.shots.map((s) => (shotIds.includes(s.id) ? { ...s, manualKey: key } : s)) }))
      const wrong = next.shots.some((s) => shotIds.includes(s.id) && key !== null && resolveKey(next.aliases, s.verdict?.primaryCar?.clusterKey ?? '') !== key)
      const car = cars.find((c) => c.key === key)
      await this.learn(next, shotIds, 'car', wrong ? 'car' : null, { car: car ? car.model || car.label : '' })
    })
  }

  /** Нова нарізка для перегляду. Старі кроки з межами до неї вже не стосуються. */
  setCut(videoId: string, cut: Cut): Promise<void> {
    return this.edit(videoId, async (analysis) => {
      const known = new Set(analysis.shots.map((s) => s.id))
      const clips = cut.clips.filter((c) => c.shotIds.length && c.shotIds.every((id) => known.has(id)) && c.startMs < c.endMs)
      this.history.set(videoId, (this.history.get(videoId) ?? []).filter((entry) => entry.cut === undefined))
      await this.update(videoId, (a) => ({ ...a, cut: { clips, trims: a.cut?.trims ?? {}, approved: null } }))
    })
  }

  trimClip(videoId: string, clipId: string, startMs: number, endMs: number): Promise<void> {
    return this.edit(videoId, async (analysis) => {
      const clip = analysis.cut?.clips.find((c) => c.id === clipId)
      if (!clip) return
      const range = { startMs: Math.max(0, startMs), endMs: Math.min(analysis.durationMs, endMs) }
      if (!(range.endMs - range.startMs >= MIN_CLIP_MS) || (range.startMs === clip.startMs && range.endMs === clip.endMs)) return
      this.remember(analysis, [], analysis.cut)
      await this.update(videoId, (a) => ({
        ...a,
        cut: a.cut && { clips: a.cut.clips.map((c) => (c.id === clipId ? { ...c, ...range } : c)), trims: { ...a.cut.trims, [clipId]: range }, approved: null }
      }))
    })
  }

  /** Скасовує останню правку разом із прикладом у пам'яті. Повертає кадри, яких вона торкалася. */
  undo(videoId: string): Promise<number[] | null> {
    return this.edit(videoId, async () => {
      const entry = this.history.get(videoId)?.pop()
      if (!entry) return null
      const { shots, examples, cut } = entry
      await this.update(videoId, (a) => ({
        ...a,
        cut: cut === undefined ? reopened(a.cut) : cut,
        shots: a.shots.map((s) => ({ ...s, ...shots.get(s.id) }))
      }))
      const { memory } = this.deps
      memory.remove([...shots.keys()].flatMap((id) => [exampleId(videoId, id, 'mark'), exampleId(videoId, id, 'car')]))
      for (const example of examples) memory.put(example)
      return [...shots.keys()]
    })
  }

  approve(videoId: string, ids: string[]): Promise<void> {
    return this.edit(videoId, async () => void (await this.update(videoId, (a) => ({ ...a, cut: a.cut && { ...a.cut, approved: ids } }))))
  }

  // ---------- Етапи ----------

  private async analyze(active: Active, { videoId, cookies, params, fresh }: StartInput): Promise<void> {
    // Без ключа качати відео немає сенсу.
    await this.deps.credentials('main')
    const saved = await this.load(videoId)
    if (!saved || saved.params.sceneThreshold !== params.sceneThreshold) await this.prepare(active, cookies, params)
    else if (fresh) await this.update(videoId, forget)
    await utimes(join(this.folder(videoId), 'analysis.json'), new Date(), new Date()).catch(() => {})
    let analysis = await this.update(videoId, (a) => ({ ...a, params }))
    await mkdir(this.temp(videoId), { recursive: true })
    analysis = await this.look(active, analysis)
    analysis = await this.mergeCars(active, analysis)
    if (params.review) analysis = await this.review(active, analysis)
    analysis = await this.update(videoId, (a) => ({ ...a, finished: true }))
    this.info(t('Розбір завершено: машин {0}, придатних кадрів {1}', groupCars(analysis).length, analysis.shots.filter(isUsable).length))
    void this.prune()
  }

  private async exec(active: Active, tool: 'yt-dlp' | 'ffmpeg' | 'ffprobe', args: string[], options: RunOptions = {}) {
    const settings = this.deps.settings()
    const command = { 'yt-dlp': ytDlpCommand, ffmpeg: ffmpegCommand, ffprobe: ffprobeCommand }[tool](settings)
    const result = await active.job.exec(command, args, { cwd: this.temp(active.videoId), ...options })
    if (result.code === 0) return result
    if (tool === 'yt-dlp') throw new VideoError(explainError(result.lines).message)
    throw new Error(`${tool}: ${explainFfmpegError(result.lines).message}`)
  }

  /** Завантажує копію у тимчасову папку й лише готовою переносить на місце. */
  private async download(active: Active, cookies: CookiesBrowser): Promise<{ file: string; bytes: number }> {
    const { videoId } = active
    const existing = await this.findProxy(videoId)
    if (existing) return existing
    const temp = this.temp(videoId)
    await mkdir(temp, { recursive: true })
    this.stage(videoId, 'proxy', 0, 100)
    const name = `ai_proxy_${videoId}`
    let stream = 0
    let last = 0
    const args = buildProxyArgs(watchUrl(videoId), cookies, this.deps.settings().ffmpegPath, name, this.deps.settings().proxyQuality)
    this.info(`yt-dlp ${args.join(' ')}`)
    await this.exec(active, 'yt-dlp', args, {
      onLine: (line) => {
        this.deps.log({ text: line, transient: isProgressLine(line) })
        const percent = parseProgress(line, 1)
        if (percent === null) return
        if (percent < last - 20) stream++
        last = percent
        this.stage(videoId, 'proxy', stream === 0 ? percent * 0.85 : 85 + percent * 0.14, 100)
      }
    })
    const file = (await readdir(temp)).find((n) => n.startsWith(`${name}.`) && !n.endsWith('.part'))
    if (!file) throw new VideoError(t('yt-dlp завершився, але файл не створено. Подробиці в лозі'))
    await renameWithRetry(join(temp, file), join(this.folder(videoId), file))
    return (await this.findProxy(videoId))!
  }

  /** Етап 1: легка копія, сцени, звук, рух і ключові кадри. Нічого не надсилає в мережу, крім запиту до YouTube. */
  private async prepare(active: Active, cookies: CookiesBrowser, params: AnalysisParams): Promise<void> {
    const { videoId } = active
    // Готову копію використовуємо знову, решту старого розбору прибираємо.
    const keep = (await this.findProxy(videoId))?.file
    for (const name of await readdir(this.folder(videoId)).catch(() => [])) {
      if (name !== keep) await rm(join(this.folder(videoId), name), { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
    }
    this.cache.delete(videoId)
    this.history.delete(videoId)
    const temp = this.temp(videoId)
    await mkdir(temp, { recursive: true })
    const saved = await this.download(active, cookies)
    const proxy = join(this.folder(videoId), saved.file)

    const probe = parseProbe((await this.exec(active, 'ffprobe', buildProbeArgs(proxy), { captureStdout: true })).stdout)
    if (!probe?.durationMs) throw new VideoError(t('Файл пошкоджений або не містить відео'))
    const { durationMs, media } = probe
    const hasAudio = media.audioCodec !== null

    this.stage(videoId, 'scenes', 0, 100)
    this.info(t('Шукаємо сцени, рух і гучні моменти'))
    const progress = createProgressReader((timeMs, summary) => {
      this.deps.log({ text: summary, transient: true })
      this.stage(videoId, 'scenes', Math.min(99, (timeMs / durationMs) * 100), 100)
    })
    await this.exec(active, 'ffmpeg', buildAnalyzeArgs(proxy, hasAudio), { onLine: (line) => void (progress(line) || this.deps.log({ text: line, transient: false })) })
    const read = (path: string): Promise<string> => readFile(join(temp, path), 'utf8')
    const shots = buildShots({
      motion: await read(MOTION_FILE),
      light: await read(LIGHT_FILE),
      audio: hasAudio ? { all: await read(AUDIO_FILES.all), low: await read(AUDIO_FILES.low), mid: await read(AUDIO_FILES.mid) } : null,
      durationMs,
      fps: media.fps,
      threshold: params.sceneThreshold
    })

    const frames = shots.flatMap((shot) => frameTimes(shot).map((timeMs, i) => ({ shot, timeMs, output: this.keyframePath(videoId, shot.id, i)! })))
    for (let i = 0; i < frames.length; i += FRAMES_PER_RUN) {
      this.stage(videoId, 'frames', i, frames.length)
      await this.exec(active, 'ffmpeg', buildKeyframeArgs(proxy, frames.slice(i, i + FRAMES_PER_RUN)))
    }
    const files = new Set(await readdir(this.folder(videoId)))
    const ready = shots.map((shot) => {
      let keyframes = 0
      while (files.has(`kf_${shot.id}_${keyframes}.jpg`)) keyframes++
      return { ...shot, keyframes }
    })
    const vertical = media.height > media.width
    const grid = gridFor(vertical)
    const sheets = planSheets(ready, grid.cols * grid.rows)
    const sheetOf = new Map(sheets.flatMap((ids, index) => ids.map((id) => [id, index] as const)))
    const analysis: Analysis = {
      version: ANALYSIS_VERSION,
      videoId,
      params,
      durationMs,
      vertical,
      hasAudio,
      shots: ready.map((s) => ({ ...s, sheetIndex: sheetOf.get(s.id) ?? null })),
      sheets: sheets.length,
      doneSheets: [],
      cars: [],
      aliases: {},
      merged: false,
      reviewed: [],
      finished: false,
      cut: null,
      proxy: saved
    }
    await this.save(analysis)
    this.info(t('Сцен: {0}, сіток кадрів: {1}', shots.length, sheets.length))
  }

  /** hints: чи показувати моделі її минулі помилки картинками. skip: приклади, які б підказали відповідь. */
  private async ask(active: Active, role: 'main' | 'second', what: string, request: Omit<VisionRequest, 'system'>, { hints = false, skip }: { hints?: boolean; skip?: ReadonlySet<string> } = {}): Promise<string> {
    const started = Date.now()
    const { system, images } = lesson(this.deps.memory.state(), this.cache.get(active.videoId)?.cars ?? [], skip)
    const { text, model } = await this.deps.client.ask(await this.deps.credentials(role), { ...request, system, images: [...(hints ? images : []), ...request.images] }, active.abort.signal)
    this.info(`${what}: ${model}, ${t('{0} с', ((Date.now() - started) / 1000).toFixed(1))}`)
    return text
  }

  private async buildSheet(active: Active, name: string, tiles: Tile[], vertical: boolean): Promise<Buffer> {
    const grid = gridFor(vertical)
    const temp = this.temp(active.videoId)
    const badges = join(temp, `${name}.rgba`)
    const output = join(temp, `${name}.jpg`)
    await writeFile(badges, renderBadges(tiles.map(({ shot, frame }) => badgeText(shot, frame, shot.keyframes)), grid))
    await this.exec(active, 'ffmpeg', buildSheetArgs(tiles.map(({ shot, frame }) => this.keyframePath(active.videoId, shot.id, frame)!), badges, grid, output))
    const data = await readFile(output)
    await Promise.all([badges, output].map((path) => rm(path, { force: true })))
    return data
  }

  /** Етап 2–3: сітки кадрів у хмару. Кожна готова сітка одразу зберігається. */
  private async look(active: Active, start: Analysis): Promise<Analysis> {
    let analysis = start
    for (let sheet = 0; sheet < analysis.sheets; sheet++) {
      if (analysis.doneSheets.includes(sheet)) continue
      this.stage(active.videoId, 'vision', analysis.doneSheets.length, analysis.sheets)
      const shots = analysis.shots.filter((s) => s.sheetIndex === sheet)
      const found = new Map<number, Verdict>()
      // Кілька пропущених кадрів доведе друга перевірка, а зіпсовану відповідь варто перепитати.
      for (let attempt = 0; attempt < 2 && found.size < shots.length * 0.75; attempt++) {
        const wanted = shots.filter((s) => !found.has(s.id))
        const tiles = wanted.flatMap((shot) => Array.from({ length: shot.keyframes }, (_, frame) => ({ shot, frame })))
        const text = await this.ask(active, 'main', t('сітка {0} з {1}', sheet + 1, analysis.sheets), {
          prompt: sheetPrompt(tiles, gridFor(analysis.vertical), analysis.cars, this.deps.settings().language),
          images: [{ label: 'Contact sheet:', data: await this.buildSheet(active, `sheet_${sheet}`, tiles, analysis.vertical) }],
          name: 'shots',
          schema: VERDICT_SCHEMA
        }, { hints: true })
        for (const [id, verdict] of parseVerdicts(text, wanted.map((s) => s.id))) found.set(id, verdict)
      }
      if (!found.size && !analysis.shots.some((s) => s.verdict)) {
        throw new AiError('model', t('Модель не дала зрозумілої відповіді. Спробуйте ще раз або змініть сервіс у розширених налаштуваннях'))
      }
      analysis = await this.update(active.videoId, (a) => ({ ...applyVerdicts(a, found), doneSheets: [...a.doneSheets, sheet] }))
    }
    return analysis
  }

  /** Один текстовий запит, який зводить докупи різні назви тієї самої машини. */
  private async mergeCars(active: Active, analysis: Analysis): Promise<Analysis> {
    if (analysis.merged) return analysis
    // Очевидне зводимо самі: часто після цього й питати вже нічого.
    const clean = await this.update(active.videoId, mergeDuplicates)
    const asked = clean.cars.filter((c) => !c.key.startsWith('manual_'))
    let merges: Merge[] = []
    if (asked.length > 1) {
      this.stage(active.videoId, 'merge')
      const text = await this.ask(active, 'main', t('об’єднання груп'), {
        prompt: mergePrompt(asked, clean.shots, (shot) => carKey(clean, shot), this.deps.settings().language),
        images: [],
        name: 'merges',
        schema: MERGE_SCHEMA
      })
      merges = parseMerges(text) ?? []
    }
    return this.update(active.videoId, (a) => ({ ...a, ...applyMerges(a.cars, a.aliases, merges), merged: true }))
  }

  /** Друга перевірка великими окремими кадрами: лише спірне й кандидати в топ. */
  private async review(active: Active, start: Analysis): Promise<Analysis> {
    let analysis = start
    const queue = reviewCandidates(analysis)
    const total = queue.length
    for (let i = 0; i < total; i += REVIEW_BATCH) {
      this.stage(active.videoId, 'review', i, total)
      const batch = queue.slice(i, i + REVIEW_BATCH).map((id) => analysis.shots.find((s) => s.id === id)!)
      const images = await Promise.all(batch.map(async (shot) => ({ label: reviewLabel(shot), data: await readFile(this.keyframePath(active.videoId, shot.id, Math.floor((shot.keyframes - 1) / 2))!) })))
      const text = await this.ask(active, 'second', t('перевірка кадрів {0} з {1}', Math.min(total, i + REVIEW_BATCH), total), {
        prompt: reviewPrompt(analysis.cars, this.deps.settings().language),
        images,
        name: 'shots',
        schema: VERDICT_SCHEMA
      }, { hints: true })
      const found = parseVerdicts(text, batch.map((s) => s.id))
      const { aliases } = analysis
      const before = new Map(batch.map((s) => [s.id, s.verdict]))
      analysis = await this.update(active.videoId, (a) => ({
        ...applyVerdicts(a, found),
        reviewed: [...a.reviewed, ...batch.map((s) => s.id)],
        shots: applyVerdicts(a, found).shots.map((shot) => {
          const next = found.get(shot.id)
          if (!next) return shot
          const previous = before.get(shot.id)
          const same = !previous || agrees(previous, next, (a, b) => resolveKey(aliases, a) === resolveKey(aliases, b))
          const sure = !next.primaryCar || next.primaryCar.confidence >= SURE
          return { ...shot, review: same && sure ? 'confirmed' : 'doubt' }
        })
      }))
    }
    // Крупні кадри могли назвати ту саму машину точніше, тобто новим ключем.
    return this.update(active.videoId, mergeDuplicates)
  }

  /** Перепитує про кадри, які людина вже оцінила, і порівнює з її рішеннями: одна або дві сітки. */
  async calibrate(videoId: string): Promise<Calibration> {
    const analysis = await this.load(videoId)
    if (!analysis) throw new Error(t('Розбір цього відео не знайдено'))
    if (this.active) throw new Error(t('Дочекайтеся завершення розбору'))
    const grid = gridFor(analysis.vertical)
    const size = grid.cols * grid.rows
    const marked = new Map(expectedFrom(analysis).map((e) => [e.shotId, e]))
    const shots = analysis.shots.filter((s) => marked.has(s.id) && s.keyframes).slice(0, size * 2)
    if (shots.length < MIN_MARKED) throw new Error(t('Спершу оцініть хоча б {0} кадрів: лайк, причина або інша машина', MIN_MARKED))
    const expected = shots.map((s) => marked.get(s.id)!)
    // Підказувати відповіді на ці самі кадри було б нечесно.
    const skip = new Set(shots.flatMap((s) => [exampleId(videoId, s.id, 'mark'), exampleId(videoId, s.id, 'car')]))
    const keyOf = (v: Verdict): string | null => (v.primaryCar ? resolveKey(analysis.aliases, v.primaryCar.clusterKey) : null)
    const found = new Map<number, Verdict>()
    await this.run(videoId, async (active) => {
      await mkdir(this.temp(videoId), { recursive: true })
      for (let i = 0; i < shots.length; i += size) {
        this.stage(videoId, 'calibrate', i / size, Math.ceil(shots.length / size))
        const tiles = shots.slice(i, i + size).map((shot) => ({ shot: { ...shot, keyframes: 1 }, frame: 0 }))
        const text = await this.ask(active, 'main', t('калібрування'), {
          prompt: sheetPrompt(tiles, grid, analysis.cars, this.deps.settings().language),
          images: [{ label: 'Contact sheet:', data: await this.buildSheet(active, 'sheet_calibrate', tiles, analysis.vertical) }],
          name: 'shots',
          schema: VERDICT_SCHEMA
        }, { hints: true, skip })
        for (const [id, verdict] of parseVerdicts(text, tiles.map((tile) => tile.shot.id))) found.set(id, verdict)
      }
      if (!found.size) throw new AiError('model', t('Модель не дала зрозумілої відповіді. Спробуйте ще раз або змініть сервіс у розширених налаштуваннях'))
    })
    await this.settled()
    const problem = this.states.get(videoId)?.problem
    if (problem) throw new Error(problem.message)
    if (!found.size) throw new JobCancelled()
    const before = new Map(shots.map((s) => [s.id, s.verdict!]))
    return { shots: shots.length, before: evaluate(expected, before, keyOf), after: evaluate(expected, found, keyOf) }
  }

  /** Фото порівнюється зі зразками кожної групи на одній сітці. */
  async findByPhoto(videoId: string, photos: string[]): Promise<PhotoMatch> {
    const analysis = await this.load(videoId)
    if (!analysis) throw new Error(t('Розбір цього відео не знайдено'))
    if (this.active) throw new Error(t('Дочекайтеся завершення розбору'))
    const groups = groupCars(analysis)
    if (!groups.length) throw new Error(t('У цьому відео не знайдено жодної машини'))
    let match: PhotoMatch | null = null
    await this.run(videoId, async (active) => {
      this.stage(videoId, 'photo')
      await mkdir(this.temp(videoId), { recursive: true })
      const images = []
      for (const [index, photo] of photos.slice(0, 3).entries()) {
        const output = join(this.temp(videoId), `photo_${index}.jpg`)
        await this.exec(active, 'ffmpeg', buildPhotoArgs(photo, output))
        images.push({ label: `reference photo ${index + 1}:`, data: await readFile(output) })
      }
      const grid = gridFor(analysis.vertical)
      const size = grid.cols * grid.rows
      const perGroup = Math.max(1, Math.min(3, Math.floor(size / groups.length)))
      const tiles = groups
        .slice(0, size)
        .flatMap(({ key }) => analysis.shots.filter((s) => isUsable(s) && carKey(analysis, s) === key).sort((a, b) => (b.verdict!.primaryCar?.confidence ?? 0) - (a.verdict!.primaryCar?.confidence ?? 0)).slice(0, perGroup))
        .map((shot) => ({ shot: { ...shot, keyframes: 1 }, frame: 0 }))
      images.push({ label: 'Contact sheet:', data: await this.buildSheet(active, 'sheet_photo', tiles, analysis.vertical) })
      const text = await this.ask(active, 'main', t('пошук за фото'), {
        prompt: photoPrompt(images.length - 1, tiles, grid, (shot) => carKey(analysis, shot), groups, this.deps.settings().language),
        images,
        name: 'photo',
        schema: PHOTO_SCHEMA
      })
      match = parsePhotoMatch(text, groups.map((g) => g.key), tiles.map((tile) => tile.shot.id))
      if (!match) throw new AiError('model', t('Модель не дала зрозумілої відповіді. Спробуйте ще раз або змініть сервіс у розширених налаштуваннях'))
    })
    await this.settled()
    const problem = this.states.get(videoId)?.problem
    if (problem) throw new Error(problem.message)
    if (!match) throw new JobCancelled()
    return match
  }
}

const exampleId = (videoId: string, shotId: number, type: 'mark' | 'car'): string => `${videoId}-${shotId}-${type}`

/** Після затвердження щось змінили: копія знову потрібна, доки не затвердять ще раз. */
const reopened = (cut: Cut | null): Cut | null => (cut?.approved ? { ...cut, approved: null } : cut)

/** Забуває відповіді моделі. Позначки, ручні групи й нарізка належать людині, тож лишаються. */
function forget(analysis: Analysis): Analysis {
  const manual = new Set(analysis.shots.flatMap((s) => (s.manualKey ? [resolveKey(analysis.aliases, s.manualKey)] : [])))
  return {
    ...analysis,
    doneSheets: [],
    cars: analysis.cars.filter((c) => manual.has(c.key)),
    merged: false,
    reviewed: [],
    finished: false,
    shots: analysis.shots.map((s) => ({ ...s, verdict: null, review: null }))
  }
}

function mergeDuplicates(analysis: Analysis): Analysis {
  const used = new Set(analysis.shots.flatMap((s) => carKey(analysis, s) ?? []))
  const own = analysis.cars.filter((c) => used.has(c.key) && !c.key.startsWith('manual_'))
  return { ...analysis, ...applyMerges(analysis.cars, analysis.aliases, duplicates(own)) }
}

/** Додає вердикти й нові машини у словник. */
function applyVerdicts(analysis: Analysis, found: Map<number, Verdict>): Analysis {
  const cars = [...analysis.cars]
  for (const { primaryCar } of found.values()) {
    if (!primaryCar) continue
    const key = resolveKey(analysis.aliases, primaryCar.clusterKey)
    if (!cars.some((c) => c.key === key)) cars.push({ key, label: primaryCar.label || key, model: primaryCar.makeModelGuess, color: primaryCar.color })
  }
  return { ...analysis, cars, shots: analysis.shots.map((s) => (found.has(s.id) ? { ...s, verdict: found.get(s.id)! } : s)) }
}

/** Нерозпізнані, найкращі, невпевнені та схожі між собою машини, за важливістю. */
export function reviewCandidates(analysis: Analysis): number[] {
  const open = analysis.shots.filter((s) => s.keyframes && !s.blank && s.manualKey === null)
  const usable = open.filter(isUsable)
  const confidence = (shot: Shot): number => shot.verdict?.primaryCar?.confidence ?? 0
  const unsure = usable.filter((s) => confidence(s) < SURE).sort((a, b) => b.verdict!.hypeScore - a.verdict!.hypeScore)
  const top = filterMoments(analysis, { ...DEFAULT_FILTER, preset: 'top', topN: REVIEW_TOP }).flatMap((m) => m.shots)
  const kind = (key: string): string => {
    const car = analysis.cars.find((c) => c.key === key)
    return `${car?.model.split(' ')[0]?.toLowerCase()}|${car?.color.toLowerCase()}`
  }
  const groups = groupCars(analysis)
  const similar = groups
    .filter((g) => groups.some((other) => other.key !== g.key && kind(other.key) === kind(g.key)))
    .flatMap((g) => usable.filter((s) => carKey(analysis, s) === g.key).sort((a, b) => confidence(a) - confidence(b)).slice(0, 3))
  const ordered = [...open.filter((s) => !s.verdict), ...top, ...unsure, ...similar].map((s) => s.id)
  // Ліміт рахує й уже перевірені, інакше продовження розбору набирало б нові й нові.
  const room = Math.max(0, REVIEW_LIMIT - analysis.reviewed.length)
  return [...new Set(ordered)].filter((id) => !analysis.reviewed.includes(id)).slice(0, room)
}
