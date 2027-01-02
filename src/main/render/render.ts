import { t } from '@shared/i18n'
import { rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { exportPlan, frameCounts, type EdlSlot, type ExportPlan, type Frame } from '@shared/edl'
import { shortSide, tierOf, type StreamChoice, type Tone } from '@shared/quality'
import { ENCODER_LABELS, type Clip, type ClipOrigin, type EncoderId, type LogLine, type Project, type Quality, type RenderResult, type Settings, type Source, type SourceSummary } from '@shared/types'
import { ConformError, type Chunk, type ChunkInput, type Conform, type Exec } from '../conform/conform'
import { clipPath } from '../folders'
import type { Capabilities } from '../services/capabilities'
import { buildProbeArgs, concatList, createProgressReader, parseProbe, type Probe } from '../services/ffmpeg'
import { explainFfmpegError } from '../services/ytdlp'
import { ffmpegCommand } from '../tools'
import { buildFinalArgs, buildSlotArgs } from './args'

interface Deps {
  conform: Conform
  capabilities: Capabilities
  settings: () => Settings
  log: (line: LogLine) => void
}

export interface RenderRun {
  exec: Exec
  signal: AbortSignal
  temp: string
  /** Частка від 0 до 1 і назва кроку. */
  onProgress: (share: number, step: string) => void
}

/** Звідки слот візьме зображення: параметри відомі ще до скачування. */
export interface SlotMedia extends Frame {
  /** local: уже на диску. */
  local: boolean
  choice: StreamChoice | null
}

const sourceOf = (project: Project, slot: EdlSlot): Source | undefined => project.sources.find((s) => s.id === slot.sourceId)

function inputFor(project: Project, slot: EdlSlot, toneMapping: boolean): ChunkInput {
  const { options } = project
  return {
    videoId: slot.videoId,
    meta: sourceOf(project, slot)?.meta ?? null,
    // У ролику HDR не буває: його однаково переводимо в SDR.
    wish: { quality: options.quality, fpsCap: options.fpsCap, color: options.color === 'native' ? 'native' : 'sdr' },
    noAudio: options.noAudio || project.montage.export.sound === 'music',
    canConvert: true,
    cookies: options.cookies,
    toneMapping,
    clip: { startSec: slot.sourceStart, endSec: slot.sourceEnd },
    batch: project.montage.slots
      .filter((other) => other !== slot && other.enabled && other.sourceId === slot.sourceId)
      .map((other) => ({ startSec: other.sourceStart, endSec: other.sourceEnd }))
  }
}

/** Готовий кліп годиться, якщо він не менший за обрану якість, не обрізаний під 9:16 і містить увесь слот. */
function readyClip(project: Project, slot: EdlSlot, choice: StreamChoice | null, needsAudio: boolean): Clip | null {
  const clip = sourceOf(project, slot)?.clips.find((c) => c.id === slot.clipId)
  const { media, fileName } = clip ?? {}
  if (!clip || !media || !fileName || media.hdr || (needsAudio && !media.audioCodec)) return null
  if (slot.sourceStart * 1000 < clip.startMs - 1 || slot.sourceEnd * 1000 > clip.endMs + 1) return null
  if (!choice) return clip
  const { stream } = choice
  const sameShape = Math.abs(media.width / media.height - stream.width / stream.height) < 0.05
  return sameShape && shortSide(media) >= shortSide(stream) - 2 && media.fps >= stream.fps - 1 ? clip : null
}

export async function slotMedia(conform: Conform, project: Project, slot: EdlSlot, toneMapping: boolean): Promise<SlotMedia | null> {
  const input = inputFor(project, slot, toneMapping)
  const choice = conform.choose(input)
  const cached = await conform.local(input, input.clip)
  const clip = readyClip(project, slot, choice, !input.noAudio)
  const media = choice?.stream ?? clip?.media
  return media ? { width: media.width, height: media.height, fps: media.fps, local: cached !== null || clip !== null, choice } : null
}

/** Весь монтаж: кожен кліп окремо приводиться до одного формату, потім одна збірка з музикою. */
export async function renderMontage(deps: Deps, project: Project, run: RenderRun): Promise<{ path: string; result: Omit<RenderResult, 'id' | 'createdAt' | 'fileName'> }> {
  const { exec, signal, temp, onProgress } = run
  const settings = deps.settings()
  const command = ffmpegCommand(settings)
  const info = (text: string): void => deps.log({ text: `▸ ${text}`, transient: false })
  const check = (args: string[]) => exec('ffmpeg', args, { captureStdout: true, stallMs: 20_000 })
  const toneMapping = await deps.capabilities.toneMapping(command, check)
  const cfrFlag = await deps.capabilities.cfrFlag(command, check)
  const preferred = await deps.capabilities.encoder(command, settings.encoder, check)

  const { slots: all, export: options, music } = project.montage
  const slots = all.filter((slot) => slot.enabled)
  if (!slots.length) throw new ConformError(t('Додайте до ролика хоча б один кліп'))
  if (music && options.sound !== 'original' && !(await stat(music.path).catch(() => null))) throw new ConformError(t('Файл музики не знайдено: {0}. Оберіть його знову', music.name))
  const expected = await Promise.all(slots.map((slot) => slotMedia(deps.conform, project, slot, toneMapping)))
  const plan = exportPlan(options, expected.filter((media) => media !== null))
  const frames = frameCounts(slots, plan.fps)
  const totalFrames = frames.reduce((a, b) => a + b, 0)
  info(t('Ролик: {0}×{1}, {2} fps, {3} с, кліпів: {4}', plan.width, plan.height, plan.fps, (totalFrames / plan.fps).toFixed(1), slots.length))

  let encoder = preferred
  let failedEncoder: EncoderId | null = null
  const encode = async (build: (encoder: EncoderId) => string[], seconds: number, onShare: (share: number) => void, accept: () => Promise<void> = async () => {}): Promise<void> => {
    for (;;) {
      try {
        await ffmpeg(build(encoder), seconds, onShare)
        return await accept()
      } catch (error) {
        if (signal.aborted || encoder === 'cpu' || !(error instanceof ConformError) || error.fatal) throw error
        // Інтегровані відеокарти часто не тягнуть 4K60. Решту ролика кодує вже процесор.
        info(t('{0} не впорався з {1}×{2}, {3} fps ({4}). Далі кодує процесор, libx264', ENCODER_LABELS[encoder], plan.width, plan.height, plan.fps, error.message))
        failedEncoder = encoder
        encoder = 'cpu'
      }
    }
  }
  const ffmpeg = async (args: string[], seconds: number, onShare: (share: number) => void): Promise<void> => {
    info(`ffmpeg ${args.map((arg) => (/[\s;,]/.test(arg) ? `"${arg}"` : arg)).join(' ')}`)
    const read = createProgressReader((timeMs, summary) => {
      deps.log({ text: summary, transient: true })
      onShare(Math.min(1, timeMs / 1000 / seconds))
    })
    const { code, lines } = await exec('ffmpeg', args, { onLine: (line) => void (read(line) || deps.log({ text: line, transient: false })) })
    if (code === 0) return
    const { message, fatal } = explainFfmpegError(lines)
    throw new ConformError(`ffmpeg: ${message}`, fatal)
  }
  const probe = async (path: string): Promise<Probe> => {
    const { code, stdout } = await exec('ffprobe', buildProbeArgs(path), { captureStdout: true })
    const found = code === 0 ? parseProbe(stdout) : null
    if (!found) throw new ConformError(t('Файл пошкоджений або не містить відео'))
    return found
  }

  /** Спершу кеш оригіналів, далі готовий кліп і лише потім YouTube. */
  const acquire = async (slot: EdlSlot, onPercent: (percent: number) => void): Promise<Chunk & { origin: ClipOrigin | null }> => {
    const input = inputFor(project, slot, toneMapping)
    const choice = deps.conform.choose(input)
    const clip = (await deps.conform.local(input, input.clip)) ? null : readyClip(project, slot, choice, !input.noAudio)
    const path = clip && clipPath(project, clip.fileName!)
    if (!clip || !path || !(await stat(path).catch(() => null))) return { ...(await deps.conform.acquire(input, { exec, signal, onPercent })), origin: null }
    info(t('Беремо готовий кліп {0}', clip.fileName!))
    return { path, probe: await probe(path), originSec: clip.startMs / 1000, sync: 'container', from: clip.origin?.from ?? 'youtube', choice, origin: clip.origin }
  }

  const parts: string[] = []
  const summary = new Map<string, SourceSummary>()
  for (const [index, slot] of slots.entries()) {
    const step = t('Кліп {0} з {1}', index + 1, slots.length)
    const at = (share: number): void => onProgress(((index + share) / slots.length) * 0.7, step)
    at(0)
    const chunk = await acquire(slot, (percent) => at((percent / 100) * 0.6))
    const output = join(temp, `n_${String(index).padStart(3, '0')}.mov`)
    const isHdr = chunk.probe.media.hdr !== null
    let tone: Tone = !isHdr ? 'none' : toneMapping ? 'zscale' : 'plain'
    const build = (id: EncoderId): string[] =>
      buildSlotArgs({ input: chunk.path, output, probe: chunk.probe, offsetSec: slot.sourceStart - chunk.originSec, speed: slot.speed, frames: frames[index]!, fps: plan.fps, canvas: { ...plan, fit: options.fit }, tone, cfrFlag }, id)
    const normalize = (): Promise<void> => encode(build, frames[index]! / plan.fps, (share) => at(0.6 + share * 0.4))
    await normalize().catch((error: unknown) => {
      if (signal.aborted || tone !== 'zscale' || !(error instanceof ConformError) || error.fatal) throw error
      info(t('Перетворення HDR не вдалося ({0}). Пробуємо без нього', error.message))
      tone = 'plain'
      return normalize()
    })
    parts.push(output)
    remember(summary, project.options.quality, chunk, tone)
  }

  const list = join(temp, 'list.txt')
  // UTF-8 без BOM: з BOM ffmpeg не впізнає перший рядок.
  await writeFile(list, concatList(parts), 'utf8')
  const path = join(temp, 'tmp_render.mp4')
  const total = totalFrames / plan.fps
  const step = t('Збірка ролика')
  onProgress(0.7, step)
  let final: Probe | null = null
  await encode(
    (id) => buildFinalArgs({ list, output: path, music: music?.path ?? null, sound: options.sound, duck: options.duck, frames: totalFrames, fps: plan.fps, mbps: plan.mbps, cfrFlag }, id),
    total,
    (share) => onProgress(0.7 + share * 0.29, step),
    async () => {
      final = await probe(path)
      const problem = verify(final, plan, total)
      if (problem) throw new ConformError(t('Файл не пройшов перевірку: {0}', problem))
    }
  )
  await Promise.all(parts.map((part) => rm(part, { force: true }).catch(() => {})))
  const { media, durationMs } = final!
  const { size } = await stat(path)
  const durationSec = (durationMs ?? total * 1000) / 1000
  return {
    path,
    result: { sizeBytes: size, media, mbps: Math.round(((size * 8) / durationSec / 1_000_000) * 10) / 10, durationSec: Math.round(durationSec * 10) / 10, encoder, failedEncoder, sources: [...summary.values()].sort((a, b) => b.count - a.count) }
  }
}

/** Що в готовому файлі не таке, як замовляли. null: усе збігається. */
export function verify({ media, pixelFormat, durationMs }: Probe, plan: ExportPlan, totalSec: number): string | null {
  if (media.width !== plan.width || media.height !== plan.height) return `${media.width}×${media.height}`
  if (media.codec !== 'h264' || pixelFormat !== 'yuv420p' || media.hdr) return `${media.codec} ${pixelFormat}`
  if (Math.abs(media.fps - plan.fps) > 0.05) return `${media.fps} fps`
  if (!media.audioCodec) return t('немає звуку')
  return durationMs === null || Math.abs(durationMs / 1000 - totalSec) > 0.1 ? t('тривалість {0} с замість {1} с', ((durationMs ?? 0) / 1000).toFixed(2), totalSec.toFixed(2)) : null
}

/** origin: слот узято з готового кліпу, тоді чесніше показати, звідки взявся сам кліп. */
function remember(summary: Map<string, SourceSummary>, wanted: Quality, { probe, from, choice, origin }: Chunk & { origin: ClipOrigin | null }, tone: Tone): void {
  const { media } = probe
  const entry: SourceSummary = {
    tier: origin?.tier ?? tierOf(media),
    fps: origin?.fps ?? Math.round(media.fps),
    hdr: origin?.hdr ?? media.hdr !== null,
    tone: origin?.tone ?? tone,
    from,
    missed: choice?.missed ? wanted : null,
    count: 1
  }
  const key = JSON.stringify(entry)
  const known = summary.get(key)
  if (known) known.count++
  else summary.set(key, entry)
}
