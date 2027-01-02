import type { Shot } from '@shared/ai'

/** Межі сцен, рух і звук рахує сам ffmpeg, тут лише зводимо його числа. */

export const MOTION_FILE = 'motion.txt'
export const LIGHT_FILE = 'light.txt'
export const AUDIO_FILES = { all: 'audio_all.txt', low: 'audio_low.txt', mid: 'audio_mid.txt' } as const

const MIN_SHOT_MS = 600
/** Спалах фар чи стробоскоп: дві різкі зміни поспіль, а картинка до і після та сама. */
const FLASH_MS = 250
/** Довший план без склейок ділиться: інакше влог одним кадром дав би один непридатний «момент». */
const MAX_SHOT_MS = 24_000
const SILENCE_DB = -55
const BLANK_SPREAD = 8

/** Один прохід декодування дає все: склейки й рух, яскравість, звук у трьох смугах. */
export function buildAnalyzeArgs(input: string, hasAudio: boolean): string[] {
  const level = (name: string, extra = ''): string =>
    `astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level${extra},ametadata=print:file=${name}`
  // select, а не fps: той підставив би на кінці сцени кадр уже з наступної.
  const video = `[0:v:0]scale=320:-2,split[m][l];[m]scdet,metadata=print:file=${MOTION_FILE}[motion];[l]select='isnan(prev_selected_t)+gte(t-prev_selected_t,0.4)',signalstats,metadata=print:file=${LIGHT_FILE}[light]`
  // Вікна по 0,2 с. Випуск і мотор переважно нижче 250 Гц, голос у смузі 400–3400 Гц.
  const audio =
    `;[0:a:0]aresample=16000,aformat=channel_layouts=mono,asetnsamples=3200:p=0,asplit=3[a][b][c];[a]${level(AUDIO_FILES.all, '+Peak_level')}[all]` +
    `;[b]lowpass=f=250,${level(AUDIO_FILES.low)}[low];[c]highpass=f=400,lowpass=f=3400,${level(AUDIO_FILES.mid)}[mid]`
  const outputs = ['motion', 'light', ...(hasAudio ? ['all', 'low', 'mid'] : [])]
  return [
    '-y',
    '-hide_banner',
    '-nostats',
    '-loglevel',
    'warning',
    '-progress',
    'pipe:1',
    '-i',
    input,
    '-filter_complex',
    video + (hasAudio ? audio : ''),
    ...outputs.flatMap((name) => ['-map', `[${name}]`]),
    '-f',
    'null',
    '-'
  ]
}

export type Sample = { time: number } & Record<string, number | null>

/** Вивід metadata=print: рядок «frame:…», далі «lavfi.фільтр.Назва=значення». */
export function parseMetadata(text: string): Sample[] {
  const samples: Sample[] = []
  for (const line of text.split('\n')) {
    if (line.startsWith('frame:')) {
      const time = Number(/pts_time:(\S+)/.exec(line)?.[1])
      samples.push({ time: Number.isFinite(time) ? time : (samples.at(-1)?.time ?? 0) })
      continue
    }
    const at = line.indexOf('=')
    const sample = samples.at(-1)
    if (at < 0 || !sample) continue
    const value = Number(line.slice(at + 1))
    sample[line.slice(line.lastIndexOf('.', at) + 1, at)] = Number.isFinite(value) ? value : null
  }
  return samples
}

export interface SceneInput {
  motion: string
  light: string
  audio: { all: string; low: string; mid: string } | null
  durationMs: number
  fps: number
  threshold: number
}

const mean = (values: number[]): number => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0)
const energy = (db: number | null | undefined): number => (db === null || db === undefined ? 0 : 10 ** (db / 10))
const decibels = (power: number): number | null => (power > 0 ? Math.round(100 * Math.log10(power)) / 10 : null)

export function buildShots(input: SceneInput): Shot[] {
  const motion = parseMetadata(input.motion)
  const light = parseMetadata(input.light)
  const audio = input.audio && { all: parseMetadata(input.audio.all), low: parseMetadata(input.audio.low), mid: parseMetadata(input.audio.mid) }

  const cuts = motion.filter((frame) => frame.time > 0 && (frame.score ?? 0) >= input.threshold).map((frame) => Math.round(frame.time * 1000))
  const isFlash = (from: number, to: number): boolean => {
    if (to - from > FLASH_MS) return false
    const before = light.findLast((s) => s.time * 1000 < from)
    const after = light.find((s) => s.time * 1000 >= to)
    return [['YAVG', 5], ['UAVG', 2.5], ['VAVG', 2.5]].every(([name, limit]) => {
      const [a, b] = [before?.[name as string], after?.[name as string]]
      return typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= (limit as number)
    })
  }
  const real: number[] = []
  for (const cut of cuts.filter((c) => c < input.durationMs)) {
    if (real.length && isFlash(real.at(-1)!, cut)) real.pop()
    else real.push(cut)
  }
  const edges = [0, ...real, input.durationMs]
  const ranges = edges.slice(1).flatMap((end, i) => {
    const start = edges[i]!
    if (end - start < MIN_SHOT_MS) return []
    const parts = Math.ceil((end - start) / MAX_SHOT_MS)
    return Array.from({ length: parts }, (_, n) => ({
      startMs: Math.round(start + ((end - start) * n) / parts),
      endMs: Math.round(start + ((end - start) * (n + 1)) / parts)
    }))
  })

  const within = (samples: Sample[]): ((startMs: number, endMs: number) => Sample[]) => {
    // Сцени йдуть за часом, тож кожен список проходимо лише раз.
    let from = 0
    return (startMs, endMs) => {
      while (from < samples.length && samples[from]!.time * 1000 < startMs) from++
      let to = from
      while (to < samples.length && samples[to]!.time * 1000 < endMs) to++
      return samples.slice(from, to)
    }
  }
  const motionIn = within(motion)
  const lightIn = within(light)
  const allIn = within(audio?.all ?? [])
  const lowIn = within(audio?.low ?? [])
  const midIn = within(audio?.mid ?? [])

  return ranges.map(({ startMs, endMs }, index) => {
    // Перший кадр порівнюється з попередньою сценою, тому це склейка, а не рух.
    const frames = motionIn(startMs, endMs).slice(1)
    const pictures = lightIn(startMs, endMs)
    const sound = allIn(startMs, endMs)
    const loudnessDb = decibels(mean(sound.map((s) => energy(s.RMS_level))))
    const peaks = sound.map((s) => s.Peak_level).filter((v) => typeof v === 'number')
    const isSilent = loudnessDb === null || loudnessDb < SILENCE_DB
    const low = mean(lowIn(startMs, endMs).map((s) => energy(s.RMS_level)))
    const mid = mean(midIn(startMs, endMs).map((s) => energy(s.RMS_level)))
    return {
      id: index + 1,
      startMs,
      endMs,
      loudnessDb,
      peakDb: peaks.length ? Math.round(Math.max(...peaks) * 10) / 10 : null,
      isSilent,
      lowBandRatio: isSilent || low + mid === 0 ? null : Math.round((low / (low + mid)) * 100) / 100,
      motionScore: Math.min(100, Math.round(((mean(frames.map((f) => f.mafd ?? 0)) * (input.fps || 30)) / 30) * 120) / 10),
      blank: pictures.length > 0 && pictures.every((p) => (p.YHIGH ?? 255) - (p.YLOW ?? 0) <= BLANK_SPREAD),
      keyframes: 0,
      sheetIndex: null,
      verdict: null,
      review: null,
      manualKey: null,
    mark: null
    }
  })
}

/** Моменти ключових кадрів, мс. */
export function frameTimes({ startMs, endMs }: Pick<Shot, 'startMs' | 'endMs'>): number[] {
  const length = endMs - startMs
  const count = length <= 7000 ? 1 : length <= 15_000 ? 2 : 3
  return Array.from({ length: count }, (_, i) => Math.round(startMs + (length * (i + 0.5)) / count))
}

/** Номери сцен для кожної сітки. Кадри однієї сцени завжди на одній сітці. */
export function planSheets(shots: Pick<Shot, 'id' | 'blank' | 'keyframes'>[], tiles: number): number[][] {
  const sheets: number[][] = []
  let used = tiles
  for (const shot of shots) {
    if (shot.blank || !shot.keyframes) continue
    if (used + shot.keyframes > tiles) {
      sheets.push([])
      used = 0
    }
    sheets.at(-1)!.push(shot.id)
    used += shot.keyframes
  }
  return sheets
}
