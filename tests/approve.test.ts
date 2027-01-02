import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_EXPORT } from '@shared/edl'
import { DEFAULT_PARAMS, type Analysis, type Mark, type Shot } from '@shared/ai'
import { DEFAULT_FILTER, filterMoments } from '@shared/ai-filter'
import { buildCut } from '@shared/cut'
import { parseTimecodes } from '@shared/timecodes'
import { DEFAULT_OPTIONS, type Settings } from '@shared/types'
import type { Analyzer } from '../src/main/ai/analyzer'
import { approveCut, releaseProxies } from '../src/main/ai/approve'
import { JsonFile } from '../src/main/json-file'
import { Projects } from '../src/main/projects'

const ID = 'dQw4w9WgXcQ'
const shot = (id: number, mark: Mark | null = null): Shot => ({
  id, startMs: (id - 1) * 4000, endMs: id * 4000, loudnessDb: -25, peakDb: -12, isSilent: false, lowBandRatio: 0.5, motionScore: 30, blank: false, keyframes: 1, sheetIndex: 0, review: null, manualKey: null, mark,
  verdict: { hasCar: true, isTalkingOrVlog: false, peopleVisible: false, carCount: 1, primaryCar: { clusterKey: 'g80', label: 'BMW M3 G80', makeModelGuess: 'BMW M3 G80', color: '', confidence: 0.9 }, allVisibleCars: [], shotType: 'rolling', angle: 'side', hypeScore: 7, qualityOk: true, shortNote: '' }
})

describe('затвердження нарізки', () => {
  let dir: string
  let file: JsonFile<unknown>
  let projects: Projects
  let analysis: Analysis
  let released: string[][]
  let analyzer: Analyzer

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'clipvault-approve-'))
    file = new JsonFile<unknown>(join(dir, 'projects.json'), () => {}, 5)
    const settings = (): Settings => ({ language: 'uk', rootDir: join(dir, 'root'), ytDlpPath: '', ffmpegPath: '', encoder: 'auto', markMode: 'player', previewQuality: '720', cleanProxy: true, proxyQuality: '720', defaults: DEFAULT_OPTIONS, exportDefaults: DEFAULT_EXPORT })
    projects = new Projects([], { file, emit: () => {}, settings, trash: async () => {} })
    const shots = [1, 2, 3, 4].map((id) => shot(id))
    analysis = {
      version: 1, videoId: ID, params: DEFAULT_PARAMS, durationMs: 16_000, vertical: false, hasAudio: true, shots, sheets: 1, doneSheets: [0],
      cars: [{ key: 'g80', label: 'BMW M3 G80', model: 'BMW M3 G80', color: '' }], aliases: {}, merged: true, reviewed: [], finished: true, cut: null, proxy: null
    }
    analysis.cut = buildCut(filterMoments(analysis, DEFAULT_FILTER), null)
    released = []
    // Сам розбір тут не потрібен: лише збережений стан і дві дії над ним.
    analyzer = {
      flush: async () => {},
      load: async () => analysis,
      approve: async (_: string, approved: string[]) => void (analysis = { ...analysis, cut: { ...analysis.cut!, approved } }),
      release: async (_: string, downloaded: ReadonlySet<string>) => void released.push([...downloaded])
    } as unknown as Analyzer
    return async () => {
      await file.flush()
      await rm(dir, { recursive: true, force: true })
    }
  })

  const withSource = async (timecodes: string): Promise<{ id: string; sourceId: string; folder: string }> => {
    const { id, folder } = await projects.create({ name: 'Edit', note: '', folder: null })
    const sourceId = projects.get(id).sources[0]!.id
    projects.updateSource(id, sourceId, { url: `https://youtu.be/${ID}`, timecodes })
    return { id, sourceId, folder }
  }
  const drop = (...ids: number[]): void =>
    void (analysis = { ...analysis, shots: analysis.shots.map((s) => (ids.includes(s.id) ? { ...s, mark: { kind: 'dropped', reason: null } } : s)) })

  it('у чергу йдуть лише залишені кліпи нарізки, а не все зі списку', async () => {
    const { id, sourceId } = await withSource('1:00-1:10 мій старий кліп')
    drop(2, 3)
    const refs = await approveCut(projects, analyzer, id, sourceId)
    const { clips, timecodes } = projects.get(id).sources[0]!
    expect(refs).toHaveLength(2)
    expect(clips.filter((c) => refs.some((r) => r.clipId === c.id)).map((c) => Math.floor(c.startMs / 4000) + 1)).toEqual([1, 4])
    expect(clips).toHaveLength(3)
    expect(timecodes).toContain('мій старий кліп')
    expect(refs.every((r) => r.sourceId === sourceId)).toBe(true)
    expect(analysis.cut!.approved).toEqual(refs.map((r) => r.clipId))
  })

  it('уже скачане вдруге не качається, а повторне затвердження не дублює таймкоди', async () => {
    const { id, sourceId, folder } = await withSource('')
    const first = await approveCut(projects, analyzer, id, sourceId)
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'one.mp4'), 'x')
    projects.patchClip(id, first[0]!, { status: 'done', fileName: 'one.mp4', sizeBytes: 1 })
    const second = await approveCut(projects, analyzer, id, sourceId)
    expect(second).toEqual(first.slice(1))
    expect(parseTimecodes(projects.get(id).sources[0]!.timecodes).segments).toHaveLength(4)
  })

  it('порожня нарізка: зрозуміла помилка, список кліпів і затвердження без змін', async () => {
    const { id, sourceId } = await withSource('')
    drop(1, 2, 3, 4)
    await expect(approveCut(projects, analyzer, id, sourceId)).rejects.toThrow('не лишилося жодного кліпу')
    expect(projects.get(id).sources[0]!.clips).toHaveLength(0)
    expect(analysis.cut!.approved).toBeNull()
  })

  it('копію просять прибрати лише за кліпами, які справді на диску', async () => {
    const { id, sourceId } = await withSource('')
    const refs = await approveCut(projects, analyzer, id, sourceId)
    projects.patchClip(id, refs[1]!, { status: 'done', fileName: 'two.mp4', sizeBytes: 1 })
    await releaseProxies(projects.get(id), analyzer)
    expect(released).toEqual([[refs[1]!.clipId]])
  })
})
