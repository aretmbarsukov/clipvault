import { t } from './i18n'

/** Вибір якості: чисті функції, спільні для вікон у renderer і завантаження в main. */

/** Найбільша коротша сторона кадру. best: усе, що є у джерелі. */
export type Quality = '720' | '1080' | '1440' | '2160' | 'best'
export type FpsCap = 'auto' | '30' | '60'
/** sdr: HDR переводимо в SDR; native: HDR не беремо зовсім; hdr: лишаємо оригінал HDR. */
export type ColorMode = 'sdr' | 'native' | 'hdr'
/** Що зробити з кольором: нічого, tone mapping або простий перехід у 8 біт. */
export type Tone = 'none' | 'zscale' | 'plain'

/** Відеопотік, який YouTube справді віддає для цього ролика. */
export interface VideoStream {
  id: string
  width: number
  height: number
  fps: number
  codec: 'h264' | 'vp9' | 'av1' | 'other'
  range: 'SDR' | 'HLG' | 'PQ'
  /** Розмір усього потоку, якщо YouTube його назвав. */
  bytes: number | null
}

export interface DownloadWish {
  quality: Quality
  fpsCap: FpsCap
  color: ColorMode
}

export interface StreamChoice {
  stream: VideoStream
  tone: Tone
  /** У джерелі немає того, що просили. */
  missed: boolean
}

type Size = Pick<VideoStream, 'width' | 'height'>
type Raw = Record<string, unknown>

export const shortSide = ({ width, height }: Size): number => Math.min(width, height)

/** Назва якості, як її дає YouTube: широке 3840×1608 це теж 2160p, вертикальне 1080×1920 це 1080p. */
export const tierOf = ({ width, height }: Size): number => Math.max(Math.min(width, height), Math.round((Math.max(width, height) * 9) / 16))

const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const CODECS: [RegExp, VideoStream['codec']][] = [
  [/^(avc|h264)/, 'h264'],
  [/^(vp9|vp09)/, 'vp9'],
  [/^av01/, 'av1']
]
/** VP9 профілю 2 та AV1 з позначкою .10 це 10 біт, навіть якщо dynamic_range не вказано. */
export const isTenBit = (codec: string): boolean => /^(vp9\.2|vp09\.0?2)/.test(codec) || /^av01\.[^.]*\.[^.]*\.10/.test(codec)

function rangeOf(raw: Raw): VideoStream['range'] {
  const range = text(raw.dynamic_range).toUpperCase()
  if (range === 'HLG') return 'HLG'
  if (/^(HDR|PQ|DV)/.test(range)) return 'PQ'
  return !range && isTenBit(text(raw.vcodec)) ? 'HLG' : 'SDR'
}

const positive = (value: unknown): number | null => (Number(value) > 0 ? Number(value) : null)
function sizeOf(raw: Raw, durationSec: number | null): number | null {
  const bitrate = positive(raw.tbr) ?? positive(raw.vbr) ?? positive(raw.abr)
  return positive(raw.filesize) ?? positive(raw.filesize_approx) ?? (bitrate && durationSec ? Math.round((bitrate * 1000 * durationSec) / 8) : null)
}

/** Список форматів yt-dlp без дублів HLS, прев'ю та кадрів, які YouTube домалював нейромережею. */
export function parseStreams(value: unknown, durationSec: number | null): { streams: VideoStream[]; audioBytes: number | null } {
  const all = Array.isArray(value) ? (value as Raw[]) : []
  const isVideo = (raw: Raw): boolean => Boolean(text(raw.vcodec)) && raw.vcodec !== 'none' && shortSide({ width: Number(raw.width) || 0, height: Number(raw.height) || 0 }) > 0
  const usable = all.filter((raw) => isVideo(raw) && raw.has_drm !== true && !/-sr$/.test(text(raw.format_id)) && !/upscaled/i.test(text(raw.format_note)))
  const best = [
    usable.filter((raw) => raw.acodec === 'none' && /^https?$/.test(text(raw.protocol))),
    usable.filter((raw) => raw.acodec === 'none'),
    usable
  ].find((group) => group.length)
  const audio = all.filter((raw) => raw.vcodec === 'none' && text(raw.acodec) && raw.acodec !== 'none')
  return {
    streams: (best ?? []).map((raw) => ({
      id: text(raw.format_id),
      width: Number(raw.width),
      height: Number(raw.height),
      fps: Math.round(Number(raw.fps) || 0),
      codec: CODECS.find(([pattern]) => pattern.test(text(raw.vcodec)))?.[1] ?? 'other',
      range: rangeOf(raw),
      bytes: sizeOf(raw, durationSec)
    })),
    audioBytes: Math.max(0, ...audio.map((raw) => sizeOf(raw, durationSec) ?? 0)) || null
  }
}

const CODEC_ORDER: VideoStream['codec'][] = ['h264', 'vp9', 'av1', 'other']
/** 29.97 і 59.94 yt-dlp округлює, але різні версії роблять це по-різному. */
const capOf = (cap: FpsCap): number => (cap === 'auto' ? Infinity : Number(cap) + 1)

/**
 * Потік для скачування. Роздільна здатність важливіша за fps і колір: «2160p» ніколи тихо не стане 1080p,
 * якщо 2160p є у HDR і цей ffmpeg уміє перевести його в SDR.
 */
export function chooseStream(streams: VideoStream[], wish: DownloadWish, toneMapping: boolean): StreamChoice | null {
  const limit = wish.quality === 'best' ? Infinity : Number(wish.quality)
  const isSdr = (s: VideoStream): boolean => s.range === 'SDR'
  const sdr = streams.filter(isSdr)
  const pool = wish.color === 'native' || (wish.color === 'sdr' && !toneMapping && sdr.length) ? sdr : streams
  if (!pool.length) return null

  const within = pool.filter((s) => shortSide(s) <= limit)
  const lowest = Math.min(...pool.map(shortSide))
  const cap = capOf(wish.fpsCap)
  const rank = (s: VideoStream): number[] => {
    const fps = s.fps <= cap ? [0, -s.fps] : [1, s.fps]
    const color = isSdr(s) === (wish.color !== 'hdr') ? 0 : 1
    return [-shortSide(s), -Math.max(s.width, s.height), ...(wish.color === 'hdr' ? [color, ...fps] : [...fps, color]), CODEC_ORDER.indexOf(s.codec), s.bytes ? 0 : 1]
  }
  const stream = (within.length ? within : pool.filter((s) => shortSide(s) === lowest)).reduce((a, b) => {
    const [x, y] = [rank(a), rank(b)]
    const index = x.findIndex((value, i) => value !== y[i])
    return index >= 0 && y[index]! < x[index]! ? b : a
  })
  const tone: Tone = isSdr(stream) || wish.color === 'hdr' ? 'none' : toneMapping ? 'zscale' : 'plain'
  return { stream, tone, missed: wish.quality !== 'best' && tierOf(stream) < limit }
}

/** «2160p60», як у плеєрі YouTube. */
export const sizeLabel = (s: Size & { fps: number }): string => `${tierOf(s)}p${s.fps ? Math.round(s.fps) : ''}`
export const streamLabel = (s: VideoStream): string => `${sizeLabel(s)} ${s.range === 'SDR' ? 'SDR' : 'HDR'}`

/** Перелік якостей від найвищої. Нижче 720p показуємо, лише якщо кращого немає. */
export function availableLabels(streams: VideoStream[]): string[] {
  const tiers = [...new Set(streams.map(tierOf))].sort((a, b) => b - a)
  const main = tiers.filter((tier) => tier >= 720)
  return (main.length ? main : tiers.slice(0, 1)).map((tier) => {
    const group = streams.filter((s) => tierOf(s) === tier)
    const fps = Math.max(...group.map((s) => s.fps))
    const ranges = [...new Set(group.map((s) => (s.range === 'SDR' ? 'SDR' : 'HDR')))].sort().reverse()
    return `${tier}p${fps || ''} ${ranges.join('+')}`
  })
}

/** Чим справжнє скачування відрізнятиметься від обраного. Порожньо: буде саме те, що просили. */
export function streamWarnings({ stream, missed }: StreamChoice, streams: VideoStream[], wish: DownloadWish): string[] {
  const warnings: string[] = []
  const limit = wish.quality === 'best' ? Infinity : Number(wish.quality)
  const label = sizeLabel(stream)
  const higher = streams.filter((s) => shortSide(s) <= limit && tierOf(s) > tierOf(stream)).sort((a, b) => shortSide(b) - shortSide(a) || b.fps - a.fps)[0]
  if (higher) warnings.push(t('{0} у цьому відео є лише в HDR, тому буде {1}', sizeLabel(higher), label))
  else if (missed) warnings.push(t('У джерелі немає {0}p, тому буде {1}', wish.quality, label))
  if (wish.fpsCap === '30' && stream.fps > capOf('30')) warnings.push(t('У джерелі лише {0} fps, кліпи буде збережено в 30 fps', stream.fps))
  if (wish.fpsCap !== '30' && stream.fps > 0 && stream.fps < 48) {
    const fast = [...new Set(streams.filter((s) => s.fps >= 48).map(tierOf))].sort((a, b) => a - b)
    if (fast.length) warnings.push(t('{0} fps у цьому відео є лише в {1}', Math.max(...streams.map((s) => s.fps)), fast.map((tier) => `${tier}p`).join(', ')))
  }
  return warnings
}

export const QUALITIES: { value: Quality; label: string }[] = [
  { value: '720', label: '720p' },
  { value: '1080', label: '1080p' },
  { value: '1440', label: '1440p' },
  { value: '2160', label: '2160p' },
  { value: 'best', label: 'Найкраща' }
]

export const FPS_CAPS: { value: FpsCap; label: string }[] = [
  { value: 'auto', label: 'Авто, спершу 60 fps' },
  { value: '30', label: 'До 30 fps' },
  { value: '60', label: 'До 60 fps' }
]

export const COLOR_MODES: { value: ColorMode; label: string; hint: string }[] = [
  { value: 'sdr', label: 'Сумісний SDR', hint: 'Рекомендовано. HDR буде переведено у звичайні кольори BT.709, 8 біт. Відкривається всюди.' },
  { value: 'native', label: 'Тільки нативний SDR', hint: 'HDR не качається зовсім, навіть якщо через це 4K стане 1080p.' },
  { value: 'hdr', label: 'Оригінал HDR 10-bit', hint: 'Для DaVinci та ручної кольорокорекції. Стандартний Медіапрогравач Windows може показати помилку 0x80004005.' }
]
