import type { DownloadOptions, EncoderId, MediaInfo } from '@shared/types'

export interface Probe {
  media: MediaInfo
  pixelFormat: string
  transfer: string
  fullRange: boolean
  /** Час першого кадру у файлі: ffmpeg відлічує -ss саме від нього. */
  startMs: number
  durationMs: number | null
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
  const seconds = (value: unknown): number | null => (Number.isFinite(Number(value ?? NaN)) ? Number(value) : null)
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
    startMs: (seconds(data.format?.start_time) ?? 0) * 1000,
    durationMs: seconds(data.format?.duration) === null ? null : seconds(data.format?.duration)! * 1000
  }
}

export type Plan =
  /** Файл уже підходить, досить його перейменувати. */
  | { kind: 'rename' }
  /** Без перекодування відео: підрізка, видалення або заміна звуку. */
  | { kind: 'copy'; trim: boolean }
  | { kind: 'encode'; trim: boolean }

/** Вирішує, чи потрібен прохід ffmpeg. Будь-яке кодування дає H.264 8-bit, тому High 10 не з'являється ніколи. */
export function planProcessing(probe: Probe, options: DownloadOptions, trim: boolean): Plan {
  const { media } = probe
  const keepOriginal = media.hdr !== null && (!options.h264 || (!options.preferSdr && options.keepHdr))
  const extraAudio = options.noAudio && media.audioCodec !== null
  // Різ без перекодування можливий лише через список монтажу MP4, зате HDR лишається недоторканим.
  if (keepOriginal) return trim || extraAudio ? { kind: 'copy', trim } : { kind: 'rename' }
  if (trim) return { kind: 'encode', trim }
  const videoOk = !options.h264 || (media.codec === 'h264' && ['yuv420p', 'yuvj420p'].includes(probe.pixelFormat))
  if (!videoOk) return { kind: 'encode', trim }
  const wrongAudio = options.h264 && media.audioCodec !== null && media.audioCodec !== 'aac'
  return extraAudio || wrongAudio ? { kind: 'copy', trim } : { kind: 'rename' }
}

/** Опції підібрано так, щоб якість була близькою до libx264 -crf 18. */
const ENCODER_ARGS: Record<EncoderId, string[]> = {
  cpu: ['-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-preset', 'fast', '-crf', '18'],
  nvenc: ['-c:v', 'h264_nvenc', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-preset', 'p5', '-rc', 'vbr', '-cq', '19', '-b:v', '0'],
  amf: ['-c:v', 'h264_amf', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-quality', 'quality', '-rc', 'cqp', '-qp_i', '18', '-qp_p', '20'],
  // QuickSync приймає кадри лише у nv12. Це те саме 8-бітне 4:2:0, у готовому файлі буде yuv420p.
  qsv: ['-c:v', 'h264_qsv', '-profile:v', 'high', '-pix_fmt', 'nv12', '-preset', 'medium', '-global_quality', '19']
}
const AAC_ARGS = ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000']
const BT709_TAGS = ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709']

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

export type ToneMapping = 'none' | 'zscale' | 'plain'

function colorFilter(probe: Probe, mode: ToneMapping): string[] {
  if (mode === 'none') return []
  if (mode === 'plain') return ['-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p', ...BT709_TAGS]
  // Вхідні параметри вказано явно: без них zscale зупиняється, якщо файл позначено не повністю.
  const input = `tin=${probe.transfer}:min=bt2020nc:pin=bt2020:rin=${probe.fullRange ? 'pc' : 'tv'}`
  const chain = [
    `zscale=${input}:t=linear:npl=100`,
    'format=gbrpf32le',
    'zscale=p=bt709',
    'tonemap=tonemap=hable:desat=0',
    'zscale=t=bt709:m=bt709:r=tv',
    'format=yuv420p'
  ]
  return ['-vf', chain.join(','), ...BT709_TAGS]
}

export interface ProcessRequest {
  input: string
  output: string
  probe: Probe
  /** null: обробити файл цілком. */
  cut: { offsetMs: number; durationMs: number } | null
  noAudio: boolean
}

const PREROLL_MS = 1500
const sec = (ms: number): string => (ms / 1000).toFixed(3)

/** Швидкий перехід трохи раніше за потрібне місце, а далі точний відлік по декодованих кадрах. */
function seekArgs({ cut, input, probe }: ProcessRequest, exact: boolean): string[] {
  if (!cut) return ['-i', input]
  const offset = Math.max(0, cut.offsetMs - probe.startMs)
  const fine = exact ? Math.min(PREROLL_MS, offset) : 0
  return ['-ss', sec(offset - fine), '-i', input, ...(exact ? ['-ss', sec(fine)] : []), '-t', sec(cut.durationMs)]
}

const HEAD = ['-y', '-hide_banner', '-nostats', '-progress', 'pipe:1']
const TAIL = ['-movflags', '+faststart']
const maps = (noAudio: boolean): string[] => ['-map', '0:v:0', ...(noAudio ? ['-an'] : ['-map', '0:a:0?'])]

export function buildEncodeArgs(request: ProcessRequest, encoder: EncoderId, toneMapping: ToneMapping): string[] {
  return [
    ...HEAD,
    ...seekArgs(request, true),
    ...maps(request.noAudio),
    ...colorFilter(request.probe, toneMapping),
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
      if (Number.isFinite(timeMs)) onUpdate(Math.max(0, timeMs), `кадр ${block.frame ?? '?'}, ${block.fps ?? '?'} fps, швидкість ${block.speed || '?'}`)
      block = {}
    }
    return true
  }
}
