import { t } from '@shared/i18n'
import type { Tone } from '@shared/quality'
import type { DownloadOptions, EncoderId, FpsCap, FrameFormat, MediaInfo } from '@shared/types'

export interface Probe {
  media: MediaInfo
  pixelFormat: string
  transfer: string
  fullRange: boolean
  /** Час початку файлу: ffmpeg відлічує -ss саме від нього. */
  startMs: number
  /** Справжня довжина, навіть якщо відлік часу у файлі починається не з нуля. */
  durationMs: number | null
  /** Початок кожної доріжки за годинником файлу. */
  videoStartMs: number
  audioStartMs: number | null
}

export const buildProbeArgs = (path: string): string[] => [
  '-v',
  'error',
  '-print_format',
  'json',
  '-show_streams',
  '-show_format',
  path
]

const HDR_TRANSFERS: Record<string, 'HLG' | 'PQ'> = { 'arib-std-b67': 'HLG', smpte2084: 'PQ' }

function parseRate(rate: unknown): number {
  const [top = 0, bottom = 1] = String(rate).split('/').map(Number)
  return top > 0 && bottom > 0 ? Math.round((top / bottom) * 100) / 100 : 0
}

/** null, якщо у файлі немає відео. */
export function parseProbe(json: string): Probe | null {
  const data = JSON.parse(json) as { streams?: Record<string, unknown>[]; format?: Record<string, unknown> }
  const video = data.streams?.find((s) => s.codec_type === 'video')
  if (!video) return null
  const audio = data.streams?.find((s) => s.codec_type === 'audio')
  const pixelFormat = String(video.pix_fmt ?? '')
  const transfer = String(video.color_transfer ?? '')
  const depth = /p(9|10|12|14|16)(?:le|be)?$/.exec(pixelFormat) ?? /^p0(10|12|16)/.exec(pixelFormat)
  const ms = (value: unknown): number | null => (Number.isFinite(Number(value ?? NaN)) ? Number(value) * 1000 : null)
  const startMs = ms(data.format?.start_time) ?? 0
  const duration = ms(data.format?.duration)
  // Matroska записує тривалістю час останнього кадру, а не довжину.
  const isMatroska = /matroska/.test(String(data.format?.format_name ?? ''))
  return {
    media: {
      width: Number(video.width) || 0,
      height: Number(video.height) || 0,
      codec: String(video.codec_name ?? ''),
      bitDepth: depth ? Number(depth[1]) : 8,
      fps: parseRate(video.avg_frame_rate) || parseRate(video.r_frame_rate),
      hdr: HDR_TRANSFERS[transfer] ?? null,
      audioCodec: audio ? String(audio.codec_name ?? '') : null
    },
    pixelFormat,
    transfer,
    fullRange: video.color_range === 'pc',
    startMs,
    durationMs: duration !== null && isMatroska ? duration - Math.max(0, startMs) : duration,
    videoStartMs: ms(video.start_time) ?? startMs,
    audioStartMs: audio ? (ms(audio.start_time) ?? startMs) : null
  }
}

export interface Changes {
  /** Кліп має іншу роздільну здатність, ніж скачаний шматок. */
  size: { width: number; height: number } | null
  fps: string | null
}

/** Копія ріже без перекодування відео. Будь-яке кодування дає H.264 8-bit, тому High 10 не з'являється ніколи. */
export function planProcessing(probe: Probe, options: DownloadOptions, changes: Changes): 'copy' | 'encode' {
  const { media } = probe
  if (options.frame !== 'original') return 'encode'
  // Оригінал HDR лишається недоторканим: різ без перекодування тримається на списку монтажу MP4.
  if (options.color === 'hdr' && media.hdr) return 'copy'
  const compatible = !options.h264 || (media.codec === 'h264' && ['yuv420p', 'yuvj420p'].includes(probe.pixelFormat))
  return media.hdr || options.precise || changes.size || changes.fps || !compatible ? 'encode' : 'copy'
}

/** «До 30 fps» із 60-кадрового джерела: рівно кожен другий кадр. */
export function reducedFps(fps: number, cap: FpsCap): string | null {
  if (cap !== '30' || fps <= 31) return null
  return Math.abs(fps - 59.94) < 0.03 ? '30000/1001' : fps >= 49 && fps <= 51 ? '25' : '30'
}

/** Опції підібрано так, щоб якість була близькою до libx264 -crf 18. */
const ENCODER_ARGS: Record<EncoderId, string[]> = {
  cpu: ['-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-preset', 'fast', '-crf', '18'],
  nvenc: ['-c:v', 'h264_nvenc', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-preset', 'p5', '-rc', 'vbr', '-cq', '19', '-b:v', '0'],
  amf: ['-c:v', 'h264_amf', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-quality', 'quality', '-rc', 'cqp', '-qp_i', '18', '-qp_p', '20'],
  // QuickSync приймає кадри лише у nv12. Це те саме 8-бітне 4:2:0, у готовому файлі буде yuv420p.
  qsv: ['-c:v', 'h264_qsv', '-profile:v', 'high', '-pix_fmt', 'nv12', '-preset', 'medium', '-global_quality', '19']
}
export const AAC_ARGS = ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000']
export const BT709_TAGS = ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709']

/** Короткий справжній запуск енкодера: список `-encoders` нічого не каже про наявність відеокарти. */
export const buildEncoderTestArgs = (encoder: EncoderId): string[] => [
  '-hide_banner',
  '-v',
  'error',
  '-f',
  'lavfi',
  '-i',
  'testsrc2=s=1280x720:r=30:d=0.1',
  ...ENCODER_ARGS[encoder],
  '-f',
  'null',
  '-'
]

function colorFilters(probe: Probe, mode: Tone): string[] {
  if (mode === 'none') return []
  if (mode === 'plain') return ['scale=out_color_matrix=bt709:out_range=tv', 'format=yuv420p']
  // Вхідні параметри вказано явно: без них zscale зупиняється, якщо файл позначено не повністю.
  const input = `tin=${probe.transfer}:min=bt2020nc:pin=bt2020:rin=${probe.fullRange ? 'pc' : 'tv'}`
  return [
    `zscale=${input}:t=linear:npl=100`,
    'format=gbrpf32le',
    'zscale=p=bt709',
    'tonemap=tonemap=hable:desat=0',
    'zscale=t=bt709:m=bt709:r=tv',
    'format=yuv420p'
  ]
}

/** Кадр готового відео. crop обрізає зайве, blur вписує весь кадр на розмитий фон. */
export interface Canvas {
  width: number
  height: number
  fit: 'crop' | 'blur'
}

/** Вертикальний кадр окремого кліпу для TikTok, Reels і Shorts. */
const CLIP_CANVAS = { width: 1080, height: 1920 }

/** Розмір змінюємо до tone mapping: на меншому кадрі він у рази швидший. */
export function frameFilters(probe: Probe, tone: Tone, canvas: Canvas | null, size: { width: number; height: number } | null): string[] {
  const color = colorFilters(probe, tone)
  if (!canvas) return [...(size ? [`scale=${size.width}:${size.height}:flags=lanczos`, 'setsar=1'] : []), ...color]
  const { width: w, height: h, fit } = canvas
  if (fit === 'crop') return [`crop=w='min(iw,ih*${w}/${h})':h='min(ih,iw*${h}/${w})'`, `scale=${w}:${h}:flags=lanczos`, 'setsar=1', ...color]
  // Фон розмиваємо в маленькому розмірі: виглядає так само, а рахується в рази швидше.
  const even = (n: number): number => Math.round(n / 8) * 2
  const small = `${even(w)}:${even(h)}`
  return [
    `scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos`,
    'setsar=1',
    ...color,
    `split[front][back];[back]scale=${small}:force_original_aspect_ratio=increase,crop=${small},gblur=sigma=10,scale=${w}:${h}[blurred];[blurred][front]overlay=(W-w)/2:(H-h)/2`,
    'setsar=1'
  ]
}

function videoFilters({ probe, frame, size, fps }: ProcessRequest, tone: Tone): string[] {
  const canvas = frame === 'original' ? null : { ...CLIP_CANVAS, fit: frame }
  const filters = [...(fps ? [`fps=${fps}`] : []), ...frameFilters(probe, tone, canvas, size)]
  return [...(filters.length ? ['-vf', filters.join(',')] : []), ...(tone === 'none' ? [] : BT709_TAGS)]
}

export interface ProcessRequest extends Changes {
  input: string
  output: string
  probe: Probe
  /** Відступ від початку файлу. */
  cut: { offsetMs: number; durationMs: number }
  noAudio: boolean
  frame: FrameFormat
}

export const PREROLL_MS = 1500
const sec = (ms: number): string => (ms / 1000).toFixed(3)

/** Швидкий перехід трохи раніше за потрібне місце, а далі точний відлік по декодованих кадрах. */
function seekArgs({ cut, input }: ProcessRequest, exact: boolean): string[] {
  const offset = Math.max(0, cut.offsetMs)
  const fine = exact ? Math.min(PREROLL_MS, offset) : 0
  return ['-ss', sec(offset - fine), '-i', input, ...(exact ? ['-ss', sec(fine)] : []), '-t', sec(cut.durationMs)]
}

export const HEAD = ['-y', '-hide_banner', '-nostats', '-progress', 'pipe:1']
export const TAIL = ['-movflags', '+faststart']
const maps = (noAudio: boolean): string[] => ['-map', '0:v:0', ...(noAudio ? ['-an'] : ['-map', '0:a:0?'])]

export function buildEncodeArgs(request: ProcessRequest, encoder: EncoderId, tone: Tone): string[] {
  return [
    ...HEAD,
    ...seekArgs(request, true),
    ...maps(request.noAudio),
    ...videoFilters(request, tone),
    ...ENCODER_ARGS[encoder],
    ...(request.noAudio ? [] : AAC_ARGS),
    ...TAIL,
    request.output
  ]
}

export function buildCopyArgs(request: ProcessRequest): string[] {
  const { audioCodec } = request.probe.media
  return [
    ...HEAD,
    ...seekArgs(request, false),
    ...maps(request.noAudio),
    '-c:v',
    'copy',
    ...(request.noAudio ? [] : audioCodec === 'aac' ? ['-c:a', 'copy'] : AAC_ARGS),
    ...TAIL,
    request.output
  ]
}

/** Збирає блоки `ключ=значення` від `-progress pipe:1`. Повертає false для звичайних рядків логу. */
export function createProgressReader(onUpdate: (timeMs: number, summary: string) => void): (line: string) => boolean {
  let block: Record<string, string> = {}
  return (line) => {
    const match = /^([a-z][a-z0-9_]*)=\s*(\S*)\s*$/.exec(line)
    if (!match) return false
    block[match[1]!] = match[2]!
    if (match[1] === 'progress') {
      // out_time_ms у ffmpeg насправді теж у мікросекундах, тому беремо однозначне поле.
      const timeMs = Number(block.out_time_us) / 1000
      if (Number.isFinite(timeMs)) onUpdate(Math.max(0, timeMs), t('кадр {0}, {1} fps, швидкість {2}', block.frame ?? '?', block.fps ?? '?', block.speed || '?'))
      block = {}
    }
    return true
  }
}

/** Один кадр у повній якості. */
export const buildFrameArgs = (input: string, output: string, timeMs: number): string[] => [
  '-y',
  '-hide_banner',
  '-ss',
  sec(timeMs),
  '-i',
  input,
  '-frames:v',
  '1',
  '-update',
  '1',
  output
]

/** Відбитки параметрів кодування: однакові кліпи можна склеїти без перекодування. */
export const buildSignatureArgs = (path: string): string[] => [
  '-v',
  'error',
  '-show_data_hash',
  'MD5',
  '-show_entries',
  'stream=codec_name,width,height,pix_fmt,r_frame_rate,time_base,sample_rate,channels,extradata_hash',
  '-of',
  'csv=p=0',
  path
]

/** Приводить кліп до спільного розміру й частоти перед склейкою. */
export function buildNormalizeArgs(
  input: string,
  output: string,
  target: { width: number; height: number; fps: number; withAudio: boolean },
  encoder: EncoderId
): string[] {
  const { width, height, fps, withAudio } = target
  const even = (n: number): number => Math.floor(n / 2) * 2
  const size = `${even(width)}:${even(height)}`
  return [
    ...HEAD,
    '-i',
    input,
    ...maps(!withAudio),
    '-vf',
    `scale=${size}:force_original_aspect_ratio=decrease,pad=${size}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps}`,
    ...ENCODER_ARGS[encoder],
    ...(withAudio ? [...AAC_ARGS, '-ac', '2'] : []),
    '-video_track_timescale',
    '90000',
    ...TAIL,
    output
  ]
}

export const buildConcatArgs = (list: string, output: string): string[] => [
  ...HEAD,
  '-f',
  'concat',
  '-safe',
  '0',
  '-i',
  list,
  '-map',
  '0',
  '-c',
  'copy',
  ...TAIL,
  output
]

/** Список для concat: апостроф у шляху закриває лапки, тому його екрануємо. */
export const concatList = (paths: string[]): string =>
  paths.map((path) => `file '${path.replaceAll('\\', '/').replaceAll("'", "'\\''")}'`).join('\n') + '\n'
