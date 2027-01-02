import type { ExportOptions } from '@shared/edl'
import type { Tone } from '@shared/quality'
import type { EncoderId } from '@shared/types'
import { AAC_ARGS, BT709_TAGS, frameFilters, HEAD, PREROLL_MS, TAIL, type Canvas, type Probe } from '../services/ffmpeg'

/** Проміжні файли майже без втрат: остаточний бітрейт задає лише фінальний прохід. */
const DRAFT_ARGS: Record<EncoderId, string[]> = {
  cpu: ['-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '14'],
  nvenc: ['-c:v', 'h264_nvenc', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-preset', 'p4', '-rc', 'vbr', '-cq', '15', '-b:v', '0'],
  amf: ['-c:v', 'h264_amf', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-quality', 'balanced', '-rc', 'cqp', '-qp_i', '14', '-qp_p', '16'],
  qsv: ['-c:v', 'h264_qsv', '-profile:v', 'high', '-pix_fmt', 'nv12', '-preset', 'faster', '-global_quality', '15']
}

/** -level не вказуємо: фіксований 5.1 ламає 4K60, а енкодер сам ставить правильний. */
function finalArgs(encoder: EncoderId, mbps: number): string[] {
  const rate = ['-b:v', `${mbps}M`, '-maxrate', `${Math.round(mbps * 1.3)}M`, '-bufsize', `${mbps * 2}M`]
  const common = ['-profile:v', 'high', '-pix_fmt', encoder === 'qsv' ? 'nv12' : 'yuv420p']
  return {
    cpu: ['-c:v', 'libx264', ...common, '-preset', 'fast', ...rate],
    nvenc: ['-c:v', 'h264_nvenc', ...common, '-preset', 'p5', '-rc', 'vbr', ...rate],
    amf: ['-c:v', 'h264_amf', ...common, '-quality', 'quality', '-rc', 'vbr_peak', ...rate],
    qsv: ['-c:v', 'h264_qsv', ...common, '-preset', 'medium', ...rate]
  }[encoder]
}

const RATE = 48_000
const sec = (value: number): string => value.toFixed(4)

export interface SlotJob {
  input: string
  output: string
  probe: Probe
  /** Відступ початку слота від початку файлу. */
  offsetSec: number
  speed: number
  /** Рівно стільки кадрів, скільки відведено в монтажному листі. */
  frames: number
  fps: number
  canvas: Canvas
  tone: Tone
  /** У старих ffmpeg цього параметра ще немає. */
  cfrFlag: boolean
}

/**
 * Один кліп за раз: розмір, fps, кольори й звук стають однаковими в усіх. Двадцять 4K-декодерів
 * одночасно не вмістилися б у пам'ять звичайного ноутбука.
 */
export function buildSlotArgs({ input, output, probe, offsetSec, speed, frames, fps, canvas, tone, cfrFlag }: SlotJob, encoder: EncoderId): string[] {
  const offset = Math.max(0, offsetSec)
  const fine = Math.min(PREROLL_MS / 1000, offset)
  const hasAudio = probe.media.audioCodec !== null
  const samples = Math.round((frames * RATE) / fps)
  const video = [
    `trim=start=${sec(fine)}`,
    `setpts=(PTS-${sec(fine)}/TB)/${speed}`,
    `fps=${fps}:start_time=0`,
    // Джерело могло скінчитися на кадр раніше: тоді тримаємо останній.
    'tpad=stop_mode=clone:stop_duration=2',
    ...frameFilters(probe, tone, canvas, null)
  ]
  const fade = Math.min(0.006, frames / fps / 4)
  const audio = [
    ...(hasAudio ? [`atrim=start=${sec(fine)}`, `asetpts=PTS-${sec(fine)}/TB`, ...(speed === 1 ? [] : [`atempo=${speed}`])] : []),
    `aresample=${RATE}:async=1:first_pts=0`,
    'aformat=sample_fmts=s16:channel_layouts=stereo',
    'apad',
    `atrim=end_sample=${samples}`,
    // Ледь помітне згладжування на склейках прибирає клацання.
    `afade=t=in:d=${sec(fade)}`,
    `afade=t=out:st=${sec(frames / fps - fade)}:d=${sec(fade)}`
  ]
  return [
    ...HEAD,
    '-ss',
    sec(offset - fine),
    '-i',
    input,
    ...(hasAudio ? [] : ['-f', 'lavfi', '-i', `anullsrc=r=${RATE}:cl=stereo`]),
    '-map',
    '0:v:0',
    '-map',
    hasAudio ? '0:a:0' : '1:a:0',
    '-vf',
    video.join(','),
    '-af',
    audio.join(','),
    '-frames:v',
    String(frames),
    ...(cfrFlag ? ['-fps_mode', 'cfr'] : []),
    ...DRAFT_ARGS[encoder],
    // Без B-кадрів час першого кадру завжди рівно нуль.
    '-bf',
    '0',
    ...BT709_TAGS,
    // AAC додав би до кожного кліпу близько 20 мс тиші, і звук з'їхав би.
    '-c:a',
    'pcm_s16le',
    '-video_track_timescale',
    '60000',
    output
  ]
}

export interface FinalJob {
  /** Список нормалізованих кліпів для concat. */
  list: string
  output: string
  music: string | null
  sound: ExportOptions['sound']
  duck: boolean
  frames: number
  fps: number
  mbps: number
  cfrFlag: boolean
}

/**
 * Гучність, до якої TikTok однаково приводить ролики. Звук, коротший за 3 с, loudnorm множить на одне
 * число: з тиші виходить NaN, а з ледь чутного шуму гуркіт. Тому короткий ролик доповнюємо тишею, зайве відріже -t.
 */
const LOUDNESS = `apad=whole_dur=4,loudnorm=I=-14:TP=-1.5:LRA=11,aresample=${RATE}`

export function buildFinalArgs({ list, output, music, sound, duck, frames, fps, mbps, cfrFlag }: FinalJob, encoder: EncoderId): string[] {
  const total = frames / fps
  const fade = Math.min(0.8, total / 4)
  const track = `[1:a]aresample=${RATE},aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=end=${sec(total)},afade=t=out:st=${sec(total - fade)}:d=${sec(fade)}`
  const engine = '[0:a]aformat=sample_fmts=fltp:channel_layouts=stereo'
  const graph =
    !music || sound === 'original'
      ? `${engine},${LOUDNESS}[a]`
      : sound === 'music'
        ? `${track},apad,atrim=end=${sec(total)},${LOUDNESS}[a]`
        : duck
          ? `${engine},asplit[clips][key];${track}[music];[music][key]sidechaincompress=threshold=0.06:ratio=5:attack=15:release=350[quiet];[clips][quiet]amix=inputs=2:duration=first:normalize=0,${LOUDNESS}[a]`
          : `${engine}[clips];${track}[music];[clips][music]amix=inputs=2:duration=first:normalize=0,${LOUDNESS}[a]`
  return [
    ...HEAD,
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    list,
    ...(music && sound !== 'original' ? ['-stream_loop', '-1', '-i', music] : []),
    '-filter_complex',
    graph,
    '-map',
    '0:v:0',
    '-map',
    '[a]',
    '-frames:v',
    String(frames),
    '-t',
    sec(total),
    '-r',
    String(fps),
    ...(cfrFlag ? ['-fps_mode', 'cfr'] : []),
    ...finalArgs(encoder, mbps),
    ...BT709_TAGS,
    ...AAC_ARGS,
    ...TAIL,
    output
  ]
}
