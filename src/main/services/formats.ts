import type { CodecKey, CodecSupport } from '@shared/codecs'
import type { PreviewQuality } from '@shared/types'

/** Прямий потік YouTube, який HTML-плеєр може відтворити без маніфесту. */
export interface MediaFormat {
  id: string
  url: string
  contentType: string
  headers: Record<string, string>
  /** Час, після якого підписана адреса перестане працювати, мс. */
  expiresAt: number | null
  video: { codec: CodecKey; height: number; fps: number } | null
  audio: { codec: CodecKey; bitrate: number; preference: number } | null
}

export interface PreviewPlan {
  video: MediaFormat
  /** null, якщо звук уже у відеопотоці або його немає зовсім. */
  audio: MediaFormat | null
}

type Raw = Record<string, unknown>
const text = (value: unknown): string => (typeof value === 'string' ? value : '')

const VIDEO_CODECS: [RegExp, string][] = [
  [/^(avc1|h264)/, 'h264'],
  [/^(vp9|vp09)/, 'vp9'],
  [/^vp8/, 'vp8'],
  [/^av01/, 'av1']
]
const AUDIO_CODECS: [RegExp, string][] = [
  [/^mp4a\.40/, 'aac'],
  [/^opus/, 'opus'],
  [/^vorbis/, 'vorbis']
]
const KEYS = new Set<string>(['mp4/h264', 'mp4/av1', 'mp4/vp9', 'webm/vp9', 'webm/vp8', 'webm/av1', 'mp4/aac', 'webm/opus', 'webm/vorbis'])

function codecKey(container: string, codec: string, table: [RegExp, string][]): CodecKey | null {
  const family = table.find(([pattern]) => pattern.test(codec))?.[1]
  const key = `${container}/${family}`
  return KEYS.has(key) ? (key as CodecKey) : null
}

const isNone = (codec: string): boolean => !codec || codec === 'none'
/** VP9 профілю 2 та AV1 з позначкою .10 це 10 біт, навіть якщо dynamic_range не вказано. */
const isTenBit = (codec: string): boolean => /^(vp9\.2|vp09\.0?2)/.test(codec) || /^av01\.[^.]*\.[^.]*\.10/.test(codec)

function expiry(url: string): number | null {
  const seconds = Number(/[?&/]expire[=/](\d{9,11})/.exec(url)?.[1])
  return seconds ? seconds * 1000 : null
}

/** yt-dlp зберігає cookies рядком «name=value; Domain=…; Path=…; name2=…». Беремо лише ті, що стосуються адреси. */
export function cookieHeader(cookies: string, host: string): string {
  const jar: { pair: string; domain: string }[] = []
  for (const part of cookies.split(/;\s*/)) {
    const [name = '', ...rest] = part.split('=')
    const value = rest.join('=')
    if (/^domain$/i.test(name)) {
      const last = jar.at(-1)
      if (last) last.domain = value.replace(/^\./, '').toLowerCase()
    } else if (rest.length && !/^(path|expires|max-age|samesite)$/i.test(name)) jar.push({ pair: `${name}=${value}`, domain: '' })
  }
  return jar
    .filter(({ domain }) => !domain || host === domain || host.endsWith(`.${domain}`))
    .map(({ pair }) => pair)
    .join('; ')
}

/** Лишає тільки прямі 8-бітні SDR-потоки: без HLS, DASH-маніфестів, DRM та HDR. */
export function parseFormats(value: unknown): MediaFormat[] {
  if (!Array.isArray(value)) return []
  return (value as Raw[]).flatMap((raw): MediaFormat[] => {
    const url = text(raw.url)
    const protocol = text(raw.protocol)
    if (!/^https?:\/\//.test(url) || (protocol !== 'https' && protocol !== 'http')) return []
    if (/\.(m3u8|mpd)(\?|$)|\/manifest\//.test(url) || raw.has_drm === true || Array.isArray(raw.fragments)) return []
    const container = { webm: 'webm', mp4: 'mp4', m4a: 'mp4' }[text(raw.ext)]
    if (!container) return []

    const vcodec = text(raw.vcodec)
    const acodec = text(raw.acodec)
    const range = text(raw.dynamic_range)
    if (!isNone(vcodec) && ((range && range !== 'SDR') || isTenBit(vcodec))) return []
    const videoCodec = isNone(vcodec) ? null : codecKey(container, vcodec, VIDEO_CODECS)
    const audioCodec = isNone(acodec) ? null : codecKey(container, acodec, AUDIO_CODECS)
    // Потік із невідомим кодеком хоча б в одній доріжці плеєр не відкриє.
    if ((!isNone(vcodec) && !videoCodec) || (!isNone(acodec) && !audioCodec) || (!videoCodec && !audioCodec)) return []

    const height = Math.min(Number(raw.height) || 0, Number(raw.width) || Infinity)
    if (videoCodec && !height) return []
    const headers = Object.fromEntries(
      Object.entries((raw.http_headers as Raw | undefined) ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    )
    const cookie = cookieHeader(text(raw.cookies), new URL(url).hostname)
    const id = text(raw.format_id)
    return [
      {
        id,
        url,
        contentType: `${videoCodec ? 'video' : 'audio'}/${container}`,
        headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) },
        expiresAt: expiry(url),
        video: videoCodec && { codec: videoCodec, height, fps: Math.round(Number(raw.fps) || 0) },
        audio: audioCodec && {
          codec: audioCodec,
          bitrate: Number(raw.abr) || Number(raw.tbr) || 0,
          // yt-dlp ставить 10 оригінальній доріжці й від'ємне число дубляжу; -drc це стиснена гучність.
          preference: (typeof raw.language_preference === 'number' ? raw.language_preference : -1) - (/drc/i.test(id) ? 100 : 0)
        }
      }
    ]
  })
}

const CODEC_ORDER = ['mp4/h264', 'webm/vp9', 'mp4/vp9', 'mp4/av1', 'webm/av1', 'webm/vp8']
/** Вище 1080p для перегляду не беремо ніколи. */
const MAX_HEIGHT = 1080
const MAX_AUDIO_BITRATE = 170

/**
 * Варіанти для перегляду від найкращого до запасних. Це окремий вибір, не пов'язаний із якістю завантаження.
 * exclude: формати, які плеєр уже спробував і не зміг відтворити.
 */
export function planPreview(formats: MediaFormat[], support: CodecSupport, quality: PreviewQuality, exclude: string[] = []): PreviewPlan[] {
  const playable = formats.filter(
    (f) => !exclude.includes(f.id) && (!f.video || support[f.video.codec]) && (!f.audio || support[f.audio.codec])
  )
  const audio =
    playable
      .filter((f) => f.audio && !f.video)
      .sort((a, b) => {
        const score = ({ audio }: MediaFormat): number =>
          audio!.preference * 1000 + (audio!.bitrate <= MAX_AUDIO_BITRATE ? audio!.bitrate : 1)
        return score(b) - score(a)
      })[0] ?? null
  const limit = Number(quality)
  const rank = ({ video, audio: own }: MediaFormat): number[] => [
    // Мовчазне відео лише тоді, коли жоден звук не підходить.
    own || audio ? 0 : 1,
    // Спершу обрана якість і нижче, далі найближча вища.
    video!.height <= limit ? 0 : 1,
    video!.height <= limit ? -video!.height : video!.height,
    own ? 0 : 1,
    video!.fps <= 30 ? 0 : video!.fps <= 60 ? 1 : 2,
    CODEC_ORDER.indexOf(video!.codec)
  ]
  return playable
    .filter((f) => f.video && f.video.height <= MAX_HEIGHT)
    .sort((a, b) => {
      const [x, y] = [rank(a), rank(b)]
      const index = x.findIndex((value, i) => value !== y[i])
      return index < 0 ? 0 : x[index]! - y[index]!
    })
    .map((video) => ({ video, audio: video.audio ? null : audio }))
}
