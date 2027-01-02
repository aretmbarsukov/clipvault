import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_EXPORT } from '@shared/edl'
import { DEFAULT_PARAMS, type Analysis, type AnalysisRun } from '../src/shared/ai'
import { carKey, filterMoments, DEFAULT_FILTER } from '../src/shared/ai-filter'
import { buildCut, cutItems } from '../src/shared/cut'
import { Analyzer } from '../src/main/ai/analyzer'
import { AiClient } from '../src/main/ai/client'
import { MemoryStore } from '../src/main/ai/memory'
import type { Credentials } from '../src/main/ai/providers'
import { DEFAULT_OPTIONS, type AppEvent, type Settings } from '../src/shared/types'

/** Справжні ffmpeg і ffprobe. Підставлені лише YouTube (готовий файл) і відповіді моделі. */
const runnable = process.platform !== 'win32' && spawnSync('ffmpeg', ['-version']).status === 0
const ID = 'dQw4w9WgXcQ'
const settings = (ytDlpPath: string): Settings => ({ language: 'uk', rootDir: '', ytDlpPath, ffmpegPath: '', encoder: 'auto', markMode: 'player', previewQuality: '720', cleanProxy: true, proxyQuality: '720', defaults: DEFAULT_OPTIONS, exportDefaults: DEFAULT_EXPORT })

interface Call { prompt: string; images: number; body: any }
const carFor = (id: number): string => ['bmw_m3_g80_black', 'bmw_g80', 'audi_rs6_grey'][id % 3]!
const shotJson = (id: number, over: object = {}): object => ({
  shotId: id, hasCar: true, isTalkingOrVlog: false, peopleVisible: false, carCount: 1, allVisibleCars: [],
  primaryCar: { clusterKey: carFor(id), label: carFor(id), makeModelGuess: carFor(id).startsWith('audi') ? 'Audi RS6' : 'BMW M3 G80', color: 'black', confidence: id === 2 ? 0.5 : 0.95 },
  shotType: 'rolling', angle: 'side', hypeScore: 7, qualityOk: true, shortNote: 'їде', ...over
})

describe.skipIf(!runnable)('розбір відео від початку до кінця', () => {
  let root: string
  let dir: string
  let ytDlp: string
  const silent = (): string => join(root, 'silent.mp4')
  const scenes = (): string => join(root, 'scenes.mp4')

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'cv-analyzer-'))
    const ff = (...args: string[]): void => void execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args], { cwd: root })
    // 20 різних планів по 1,5 с, один із них чорний, плюс звук із тихою серединою.
    const plans = Array.from({ length: 20 }, (_, i) => (i === 4 ? 'color=black:s=426x240:r=25:d=1.5' : `testsrc2=s=426x240:r=25:d=1.5,hue=h=${i * 77}:b=${(i % 5) - 2},${i % 2 ? 'negate' : 'null'}`))
    ff(...plans.flatMap((p) => ['-f', 'lavfi', '-i', p]), '-filter_complex', `${plans.map((_, i) => `[${i}:v]format=yuv420p,setsar=1[v${i}]`).join(';')};${plans.map((_, i) => `[v${i}]`).join('')}concat=n=20:v=1[v]`, '-map', '[v]', '-c:v', 'libx264', '-preset', 'ultrafast', silent())
    ff('-i', silent(), '-f', 'lavfi', '-i', "aevalsrc='if(between(t,10,20),0,0.5*sin(2*PI*100*t))':s=44100:d=30", '-c:v', 'copy', '-c:a', 'aac', scenes())
  }, 60_000)
  afterAll(() => rm(root, { recursive: true, force: true }))

  const useVideo = async (file: string, script = `cp '${file}' "$name"`): Promise<void> => {
    ytDlp = join(dir, 'yt-dlp')
    // Останній із шаблонів -o вказує, куди покласти файл.
    await writeFile(ytDlp, `#!/bin/bash\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && name="\${2/\\%(ext)s/mp4}"; shift; done\necho "[download]  50.0% of 1MiB"\n${script}\n`)
    await chmod(ytDlp, 0o755)
  }
  beforeEach(async () => {
    dir = await mkdtemp(join(root, 'run-'))
    await useVideo(scenes())
  })

  const open = (reply: (call: Call, index: number) => Response, credentials: Partial<Credentials> = {}) => {
    const calls: Call[] = []
    const events: AppEvent[] = []
    const logs: string[] = []
    const client = new AiClient({
      http: async (_url, init) => {
        const body = JSON.parse(String(init.body))
        const parts = body.contents[0].parts as { text?: string; inlineData?: unknown }[]
        const call = { prompt: parts.map((p) => p.text ?? '').join('\n'), images: parts.filter((p) => p.inlineData).length, body }
        calls.push(call)
        return reply(call, calls.length)
      },
      sleep: async () => {},
      log: (text) => logs.push(text),
      onWait: () => {}
    })
    const memory = new MemoryStore({ path: join(dir, 'ai_feedback.json'), emit: () => {}, onError: (error) => logs.push(error.message) })
    const analyzer = new Analyzer({
      memory, thumb: async (path) => (existsSync(path) ? '/9j/AAAA' : null),
      dir: join(dir, 'ai'), settings: () => settings(ytDlp), client,
      credentials: async () => ({ provider: 'gemini', key: 'k', baseUrl: null, models: ['gemini-3.8-flash'], ...credentials }),
      emit: (event) => events.push(event), log: (line) => logs.push(line.text)
    })
    const run = async (over: object = {}): Promise<{ analysis: Analysis | null; run: AnalysisRun | undefined }> => {
      await analyzer.start({ videoId: ID, cookies: 'none', params: DEFAULT_PARAMS, fresh: false, ...over })
      await analyzer.settled()
      return { analysis: await analyzer.load(ID), run: analyzer.runs().find((r) => r.videoId === ID) }
    }
    return { analyzer, memory, run, calls, events, logs }
  }
  const ok = (text: unknown): Response => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(text) }] } }] }))
  const idsIn = (prompt: string): number[] => [...new Set([...prompt.matchAll(/shot (\d+)\b/g)].map((m) => Number(m[1])))]
  const model = (call: Call): Response => {
    if (call.prompt.includes('"merges"')) return ok({ merges: [{ to: 'bmw_m3_g80_black', from: ['bmw_g80'], label: 'Чорна BMW M3 G80', model: 'BMW M3 G80' }] })
    return ok({ shots: idsIn(call.prompt).map((id) => shotJson(id)) })
  }
  const files = async (): Promise<string[]> => (await readdir(join(dir, 'ai'), { recursive: true })).map(String)

  it('сцени, звук, сітки, злиття й друга перевірка', async () => {
    const { run, calls } = open(model)
    const { analysis, run: state } = await run()
    expect(state).toMatchObject({ stage: null, problem: null })
    expect(analysis!.shots).toHaveLength(20)
    expect(analysis!.shots[1]!.startMs).toBeGreaterThanOrEqual(1480)
    expect(analysis!.shots[1]!.startMs).toBeLessThanOrEqual(1520)
    expect(analysis!.shots[4]).toMatchObject({ blank: true, verdict: null })
    expect(analysis!.shots[1]!.isSilent).toBe(false)
    expect(analysis!.shots[1]!.lowBandRatio).toBeGreaterThan(0.8)
    expect(analysis!.shots[9]!.isSilent).toBe(true)
    // 19 кадрів це дві сітки 4×4.
    expect(analysis).toMatchObject({ sheets: 2, doneSheets: [0, 1], merged: true, finished: true })
    expect(calls.slice(0, 2).every((c) => c.images === 1)).toBe(true)
    // Чорний кадр у хмару не йде.
    expect(calls.slice(0, 2).flatMap((c) => idsIn(c.prompt))).not.toContain(5)
    // Друга сітка вже знає машини з першої.
    expect(calls[1]!.prompt).toContain('bmw_m3_g80_black')
    expect(new Set(analysis!.shots.filter((s) => s.verdict).map((s) => carKey(analysis!, s)))).toEqual(new Set(['bmw_m3_g80_black', 'audi_rs6_grey']))
    // Перевірка йде окремими кадрами, не сіткою, і не всім роликом.
    const review = calls.slice(3)
    expect(review.length).toBeGreaterThan(0)
    expect(review[0]!.images).toBeGreaterThan(1)
    expect(analysis!.reviewed.length).toBeLessThan(19)
    expect(analysis!.reviewed).toContain(2)
    expect(analysis!.shots[1]!.review).toBe('doubt')
    expect(analysis!.shots.some((s) => s.review === 'confirmed')).toBe(true)
  }, 60_000)

  it('після завершення лишаються тільки дані й ключові кадри', async () => {
    const { run, analyzer } = open(model)
    await run()
    const names = await files()
    expect(names.filter((n) => /sheet_|\.txt|\.rgba|tmp/.test(n))).toEqual([])
    expect(names.filter((n) => /kf_/.test(n))).toHaveLength(20)
    expect(existsSync(analyzer.keyframePath(ID, 1, 0)!)).toBe(true)
    await analyzer.clear(ID)
    expect(await files()).toEqual([])
    expect(await analyzer.load(ID)).toBeNull()
  }, 60_000)

  it('ліміт посеред роботи: зроблене збережено, продовження не повторює сіток і завантаження', async () => {
    const quota = (): Response => new Response(JSON.stringify({ error: { message: 'q', details: [{ violations: [{ quotaId: 'GenerateRequestsPerDay-FreeTier' }] }] } }), { status: 429 })
    const first = open((call, index) => (index === 1 ? model(call) : quota()))
    const stopped = await first.run()
    expect(stopped.run!.problem!.kind).toBe('quota')
    expect(stopped.analysis).toMatchObject({ doneSheets: [0], finished: false })
    expect(filterMoments(stopped.analysis!, DEFAULT_FILTER).length).toBeGreaterThan(0)

    // Після перезапуску застосунку YouTube вже не потрібен.
    await useVideo(scenes(), 'exit 1')
    const second = open(model)
    const resumed = await second.run()
    expect(resumed.analysis).toMatchObject({ doneSheets: [0, 1], finished: true })
    expect(idsIn(second.calls[0]!.prompt)).not.toContain(1)
  }, 60_000)

  it('повторний запуск готового розбору не робить запитів', async () => {
    await open(model).run()
    const again = open(model)
    expect((await again.run()).analysis!.finished).toBe(true)
    expect(again.calls).toHaveLength(0)
  }, 60_000)

  it('зупинка під час завантаження вбиває процес і прибирає проксі', async () => {
    await useVideo(scenes(), `cp '${scenes()}' "$name.part"; sleep 30`)
    const { analyzer } = open(model)
    await analyzer.start({ videoId: ID, cookies: 'none', params: DEFAULT_PARAMS, fresh: false })
    await new Promise((resolve) => setTimeout(resolve, 400))
    const started = Date.now()
    await analyzer.stop()
    expect(Date.now() - started).toBeLessThan(3000)
    expect((await files()).filter((n) => /ai_proxy_/.test(n))).toEqual([])
    expect(analyzer.runs().find((r) => r.videoId === ID)).toMatchObject({ stage: null, problem: null })
  }, 20_000)

  it('відео без звуку', async () => {
    await useVideo(silent())
    const { analysis } = await open(model).run()
    expect(analysis).toMatchObject({ hasAudio: false, finished: true })
    expect(analysis!.shots.every((s) => s.isSilent)).toBe(true)
  }, 60_000)

  it('нуль машин: завершується без злиття й без помилки', async () => {
    const { run, calls } = open((call) => ok({ shots: idsIn(call.prompt).map((id) => shotJson(id, { hasCar: false, primaryCar: null, shotType: 'other' })) }))
    const { analysis, run: state } = await run()
    expect(state!.problem).toBeNull()
    expect(analysis!.finished).toBe(true)
    expect(filterMoments(analysis!, DEFAULT_FILTER)).toEqual([])
    expect(calls.some((c) => c.prompt.includes('"merges"'))).toBe(false)
  }, 60_000)

  it('модель відповідає нісенітницею: зрозуміла помилка, а не порожній «успіх»', async () => {
    const { analysis, run: state } = await open(() => ok('вибачте')).run()
    expect(state!.problem!.kind).toBe('model')
    expect(analysis!.finished).toBe(false)
  }, 60_000)

  it('помилка YouTube показується як помилка відео', async () => {
    await useVideo(scenes(), 'echo "ERROR: [youtube] x: Private video" >&2; exit 1')
    const { analysis, run: state } = await open(model).run()
    expect(analysis).toBeNull()
    expect(state!.problem).toMatchObject({ kind: 'video', message: 'Це приватне відео' })
  }, 60_000)

  it('ручна зміна групи зберігається, нову групу можна назвати', async () => {
    const { analyzer, run } = open(model)
    await run()
    await analyzer.assign(ID, [1, 2], { label: 'Моя Supra' })
    await analyzer.assign(ID, [3], { key: 'bmw_g80' })
    const saved = JSON.parse(await readFile(join(dir, 'ai', ID, 'analysis.json'), 'utf8')) as Analysis
    expect(carKey(saved, saved.shots[0]!)).toBe(carKey(saved, saved.shots[1]!))
    expect(saved.cars.find((c) => c.key === carKey(saved, saved.shots[0]!))!.label).toBe('Моя Supra')
    expect(carKey(saved, saved.shots[2]!)).toBe('bmw_m3_g80_black')
    await analyzer.assign(ID, [1], null)
    expect((await analyzer.load(ID))!.shots[0]!.manualKey).toBeNull()
  }, 60_000)

  it('пошук за фото: одним запитом надсилає фото й зразки груп', async () => {
    const { analyzer, run, calls } = open((call) => (call.prompt.includes('reference photo') ? ok({ clusterKey: 'audi_rs6_grey', shotIds: [], note: 'та сама решітка' }) : model(call)))
    await run()
    const before = calls.length
    const photo = join(dir, 'моє фото.png')
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=s=3000x2000', '-frames:v', '1', photo])
    expect(await analyzer.findByPhoto(ID, [photo])).toEqual({ key: 'audi_rs6_grey', shotIds: [], note: 'та сама решітка' })
    expect(calls.length - before).toBe(1)
    expect(calls.at(-1)!.images).toBe(2)
    expect((await files()).filter((n) => /sheet_|photo|tmp/.test(n))).toEqual([])
  }, 60_000)

  // ---------- 1.7: легка копія, правки людини, калібрування ----------

  const proxyFile = (): string => join(dir, 'ai', ID, `ai_proxy_${ID}.mp4`)
  const cutOf = async (analyzer: Analyzer): Promise<void> => analyzer.setCut(ID, buildCut(filterMoments((await analyzer.load(ID))!, DEFAULT_FILTER), null))

  it('копія лишається після розбору й перезапуску, доки нарізку не затвердять і не скачають', async () => {
    const { analyzer, run } = open(model)
    const { analysis } = await run()
    expect(existsSync(proxyFile())).toBe(true)
    expect(analysis!.proxy).toMatchObject({ file: `ai_proxy_${ID}.mp4` })
    expect(analyzer.proxyPath(ID)).toBe(proxyFile())
    await analyzer.prune()
    await cutOf(analyzer)
    const items = cutItems((await analyzer.load(ID))!, 'time')
    const ids = items.map((i) => `${i.startMs}-${i.endMs}`)
    // Скачане раніше, але ще не затверджене копію не прибирає.
    await analyzer.release(ID, new Set(ids))
    expect(existsSync(proxyFile())).toBe(true)
    await analyzer.approve(ID, ids)
    await analyzer.release(ID, new Set(ids.slice(1)))
    expect(existsSync(proxyFile())).toBe(true)
    // Після нової правки потрібне нове затвердження.
    await analyzer.mark(ID, items[0]!.shotIds, { kind: 'dropped', reason: null })
    await analyzer.release(ID, new Set(ids))
    expect(existsSync(proxyFile())).toBe(true)
    const reopened = open(model).analyzer
    await reopened.prune()
    expect((await reopened.load(ID))!.proxy!.bytes).toBeGreaterThan(1000)
    await reopened.approve(ID, ids.slice(1))
    await reopened.release(ID, new Set(ids))
    expect(existsSync(proxyFile())).toBe(false)
    expect((await reopened.load(ID))!.proxy).toBeNull()
  }, 60_000)

  it('копію можна прибрати й завантажити знову без запитів до ШІ', async () => {
    const { analyzer, run, calls } = open(model)
    await run()
    const before = calls.length
    expect(await analyzer.storage()).toMatchObject({ videos: 1 })
    await analyzer.clearProxies()
    expect(await analyzer.storage()).toEqual({ videos: 0, bytes: 0 })
    await analyzer.fetchProxy(ID, 'none')
    await analyzer.settled()
    expect((await analyzer.load(ID))!.proxy).not.toBeNull()
    expect(calls).toHaveLength(before)
  }, 60_000)

  it('«Розібрати заново» не качає відео вдруге й не забуває рішень людини', async () => {
    const first = open(model)
    await first.run()
    await first.analyzer.mark(ID, [1], { kind: 'dropped', reason: 'boring' })
    await first.analyzer.assign(ID, [2], { label: 'BMW M5 F90' })
    await useVideo(scenes(), 'exit 1')
    const { analysis, run } = await first.run({ fresh: true })
    expect(run!.problem).toBeNull()
    expect(analysis).toMatchObject({ finished: true, sheets: 2 })
    expect(analysis!.shots[0]!.mark).toEqual({ kind: 'dropped', reason: 'boring' })
    expect(analysis!.cars.find((c) => c.key === carKey(analysis!, analysis!.shots[1]!))!.label).toBe('BMW M5 F90')
  }, 60_000)

  it('викидання, причина і Ctrl+Z: приклад з’являється й зникає разом із позначкою', async () => {
    const { analyzer, memory, run } = open(model)
    await run()
    await cutOf(analyzer)
    const shotAt = async (index: number) => (await analyzer.load(ID))!.shots[index]!
    await analyzer.mark(ID, [1], { kind: 'dropped', reason: null })
    expect(memory.state().examples).toEqual([])
    await analyzer.mark(ID, [1], { kind: 'dropped', reason: 'vlog' })
    expect(memory.state().examples).toMatchObject([{ kind: 'dropped', reason: 'vlog', shotId: 1, aiCar: 'BMW M3 G80', crop: '/9j/AAAA' }])
    await analyzer.mark(ID, [2], { kind: 'top', reason: null })
    await analyzer.assign(ID, [3], { label: 'BMW M4 F82' })
    expect(memory.state().examples.map((e) => [e.shotId, e.kind, e.car])).toEqual(expect.arrayContaining([[3, 'car', 'BMW M4 F82'], [2, 'top', ''], [1, 'dropped', '']]))
    const clip = (await analyzer.load(ID))!.cut!.clips.find((c) => c.id === '2')!
    await analyzer.trimClip(ID, '2', clip.startMs - 500, clip.endMs)
    // Надто короткий відрізок не приймається і в історію не потрапляє.
    await analyzer.trimClip(ID, '2', clip.endMs - 100, clip.endMs)
    expect((await analyzer.load(ID))!.cut!.clips.find((c) => c.id === '2')!.startMs).toBe(clip.startMs - 500)

    expect(await analyzer.undo(ID)).toEqual([])
    expect((await analyzer.load(ID))!.cut!.clips.find((c) => c.id === '2')).toEqual(clip)
    expect(await analyzer.undo(ID)).toEqual([3])
    expect((await shotAt(2)).manualKey).toBeNull()
    expect(await analyzer.undo(ID)).toEqual([2])
    // Викидання й причина це одна дія.
    expect(await analyzer.undo(ID)).toEqual([1])
    expect((await shotAt(0)).mark).toBeNull()
    expect(memory.state().examples).toEqual([])
    expect(await analyzer.undo(ID)).toBeNull()
  }, 60_000)

  it('скасування повертає попередню оцінку разом із прикладом', async () => {
    const { analyzer, memory, run } = open(model)
    await run()
    await analyzer.mark(ID, [1], { kind: 'top', reason: null })
    await analyzer.mark(ID, [1], { kind: 'dropped', reason: null })
    expect(memory.state().examples).toEqual([])
    await analyzer.undo(ID)
    expect((await analyzer.load(ID))!.shots[0]!.mark).toEqual({ kind: 'top', reason: null })
    expect(memory.state().examples).toMatchObject([{ kind: 'top' }])
  }, 60_000)

  it('позначка під час розбору не губиться, коли приходить відповідь моделі', async () => {
    let analyzer: Analyzer | null = null
    const marks: Promise<void>[] = []
    const session = open((call, index) => {
      if (index === 2) marks.push(analyzer!.mark(ID, [1], { kind: 'dropped', reason: 'people' }))
      return model(call)
    })
    analyzer = session.analyzer
    const { analysis } = await session.run()
    await Promise.all(marks)
    expect(marks).toHaveLength(1)
    expect((analysis!.shots[0]!)).toMatchObject({ mark: { kind: 'dropped', reason: 'people' } })
    await analyzer.flush()
    const disk = JSON.parse(await readFile(join(dir, 'ai', ID, 'analysis.json'), 'utf8')) as Analysis
    expect(disk.finished).toBe(true)
    expect(disk.shots[0]!.mark).not.toBeNull()
  }, 60_000)

  it('пам’ять іде в кожен запит, а виправлена машина ще й картинкою', async () => {
    const { memory, run, calls } = open(model)
    memory.saveRule({ id: null, text: 'Темно-зелена BMW частіше G80', enabled: true })
    memory.put({ id: 'x-1-car', at: 1, videoId: 'x', shotId: 1, kind: 'car', reason: null, aiCar: 'BMW M4 F82', shotType: 'rolling', angle: 'front', hypeScore: 7, note: '', car: 'BMW M3 G80', crop: '/9j/AAAA' })
    await run()
    expect(calls.every((c) => JSON.stringify(c.body).includes('Темно-зелена BMW частіше G80'))).toBe(true)
    expect(calls[0]!.images).toBe(2)
    expect(calls[0]!.prompt).toContain('this is \"BMW M3 G80\"'.replaceAll('\\', ''))
    expect(calls.find((c) => c.prompt.includes('"merges"'))!.images).toBe(0)
  }, 60_000)

  it('калібрування: одна сітка з оцінених кадрів, чесне порівняння до й після', async () => {
    let learned = false
    const { analyzer, run, calls } = open((call) => (learned ? ok({ shots: idsIn(call.prompt).map((id) => shotJson(id, id <= 3 ? { isTalkingOrVlog: true, shotType: 'talking_vlog', hypeScore: 2 } : {})) }) : model(call)))
    await run()
    await expect(analyzer.calibrate(ID)).rejects.toThrow('Спершу оцініть')
    for (const id of [1, 2, 3]) await analyzer.mark(ID, [id], { kind: 'dropped', reason: 'vlog' })
    for (const id of [6, 7, 8, 9]) await analyzer.mark(ID, [id], { kind: 'kept', reason: null })
    const before = calls.length
    learned = true
    const result = await analyzer.calibrate(ID)
    expect(calls.length - before).toBe(1)
    expect(idsIn(calls.at(-1)!.prompt)).toEqual([1, 2, 3, 6, 7, 8, 9])
    // Відповіді на ті самі кадри моделі не підказуємо.
    expect(JSON.stringify(calls.at(-1)!.body)).not.toContain('the user removed it')
    expect(result).toMatchObject({ shots: 7, before: { missed: 0, junk: 43 }, after: { missed: 0, junk: 0, cars: 100 } })
    // Сам розбір калібрування не змінює.
    expect((await analyzer.load(ID))!.shots[0]!.verdict!.isTalkingOrVlog).toBe(false)
  }, 60_000)
})
