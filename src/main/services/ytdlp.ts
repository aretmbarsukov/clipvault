import { t, type TextKey } from '@shared/i18n'
import type { CookiesBrowser, DownloadOptions, ErrorCode, VideoMeta } from '@shared/types'

function commonArgs(cookies: CookiesBrowser, ffmpegPath: string): string[] {
  return [
    '--ignore-config',
    '--no-playlist',
    '--encoding',
    'utf-8',
    '--color',
    'never',
    '--socket-timeout',
    '30',
    ...(ffmpegPath ? ['--ffmpeg-location', ffmpegPath] : []),
    ...(cookies === 'none' ? [] : ['--cookies-from-browser', cookies])
  ]
}

export function buildMetaArgs(url: string, cookies: CookiesBrowser, ffmpegPath: string): string[] {
  return [...commonArgs(cookies, ffmpegPath), '--dump-json', '--no-download', '--', url]
}

/** Кожен варіант має запасний, тому вибір не падає, якщо SDR або потрібної якості немає. */
export function buildFormat(options: Pick<DownloadOptions, 'quality' | 'preferSdr' | 'noAudio'>, vertical = false): string {
  // У вертикального 1080×1920 якість задає ширина: обмеження за висотою дало б 608×1080.
  const limit = options.quality === 'best' ? '' : `[${vertical ? 'width' : 'height'}<=${options.quality}]`
  const audio = options.noAudio ? '' : '+bestaudio'
  return [...(options.preferSdr ? [`bestvideo${limit}[dynamic_range=SDR]${audio}`] : []), `bestvideo${limit}${audio}`, 'best'].join('/')
}

export interface Section {
  startMs: number
  endMs: number
}

const PADDING_MS = 3000

/** Відрізок для завантаження: для точної порізки беремо по 3 секунди запасу з кожного боку. */
export function downloadSection(clip: Section, precise: boolean, durationSec: number | null): Section {
  if (!precise) return { startMs: clip.startMs, endMs: clip.endMs }
  const limit = durationSec === null ? Infinity : Math.max(durationSec * 1000, clip.endMs)
  return { startMs: Math.max(0, clip.startMs - PADDING_MS), endMs: Math.min(limit, clip.endMs + PADDING_MS) }
}

/** Завантаження без перекодування: потоки копіюються як є, різ і конвертація відбуваються потім локально. */
export function buildDownloadArgs(
  url: string,
  section: Section,
  options: DownloadOptions,
  context: { ffmpegPath: string; vertical: boolean; tempName: string }
): string[] {
  return [
    ...commonArgs(options.cookies, context.ffmpegPath),
    '--force-overwrites',
    '--newline',
    '--no-mtime',
    '--retries',
    '5',
    '--fragment-retries',
    '5',
    '-f',
    buildFormat(options, context.vertical),
    '-S',
    // Серед рівних за якістю потоків H.264 і AAC обходяться без перекодування.
    options.preferSdr ? 'lang,res,fps,vcodec:h264,acodec:aac' : 'lang,res,fps,hdr,acodec:aac',
    '--merge-output-format',
    'mp4',
    '--download-sections',
    `*${section.startMs / 1000}-${section.endMs / 1000}`,
    // MP4 зберігає точку початку відрізка, WebM і MKV зсувають її до ключового кадру.
    '--downloader-args',
    'ffmpeg_o:-f mp4',
    '-o',
    `${context.tempName}.%(ext)s`,
    '--',
    url
  ]
}

/** Легка копія всього відео для розмітки: H.264 до 480p, щоб відкривалася швидко. */
export const buildPreviewArgs = (url: string, cookies: CookiesBrowser, ffmpegPath: string): string[] => [
  ...commonArgs(cookies, ffmpegPath),
  '--force-overwrites',
  '--newline',
  '--no-mtime',
  '-f',
  'bestvideo[vcodec^=avc1][height<=480]+bestaudio[ext=m4a]/best[ext=mp4][height<=480]/bestvideo[height<=480]+bestaudio/best',
  '--merge-output-format',
  'mp4',
  '-o',
  'preview.%(ext)s',
  '--',
  url
]

/** Тимчасова копія для AI-розбору. res у сортуванні це менша сторона, тож вертикальні відео теж беруться в 480p. */
export const buildProxyArgs = (url: string, cookies: CookiesBrowser, ffmpegPath: string, name: string): string[] => [
  ...commonArgs(cookies, ffmpegPath),
  '--force-overwrites',
  '--newline',
  '--no-mtime',
  '--retries',
  '5',
  '-f',
  'bestvideo+bestaudio/best/bestvideo',
  '-S',
  'res:480,fps:30,vcodec:h264,acodec:aac,lang',
  '--merge-output-format',
  'mp4',
  '-o',
  `${name}.%(ext)s`,
  '--',
  url
]

export const buildAudioArgs = (url: string, cookies: CookiesBrowser, ffmpegPath: string): string[] => [
  ...commonArgs(cookies, ffmpegPath),
  '--force-overwrites',
  '--newline',
  '--no-mtime',
  '-f',
  'bestaudio/best',
  '-S',
  'lang',
  '-x',
  '--audio-format',
  'mp3',
  '--audio-quality',
  '0',
  '-o',
  'audio.%(ext)s',
  '--',
  url
]

/** Відсоток з рядка yt-dlp або ffmpeg; null, якщо це не рядок прогресу. */
export function parseProgress(line: string, durationMs: number): number | null {
  const time = /\btime=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(line)
  if (time) {
    const ms = (Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3])) * 1000
    return Math.min(99, Math.max(0, (ms / durationMs) * 100))
  }
  const percent = /^\[download\]\s+(\d+(?:\.\d+)?)%/.exec(line)
  return percent ? Math.min(99, Number(percent[1])) : null
}

export const isProgressLine = (line: string): boolean => /^(frame=|size=)|^\[download\]\s+\d/.test(line)

export function parseMeta(json: string): VideoMeta {
  const data = JSON.parse(json) as Record<string, unknown>
  const text = (key: string): string => (typeof data[key] === 'string' ? (data[key] as string) : '')
  const ranges = (key: string): { startSec: number; endSec: number; raw: Record<string, unknown> }[] =>
    (Array.isArray(data[key]) ? (data[key] as Record<string, unknown>[]) : [])
      .map((raw) => ({ startSec: Number(raw.start_time), endSec: Number(raw.end_time), raw }))
      .filter((r) => Number.isFinite(r.startSec) && Number.isFinite(r.endSec))
  const formats = Array.isArray(data.formats) ? (data.formats as Record<string, unknown>[]) : []
  // Менша сторона кадру: для вертикального 1080×1920 це 1080.
  const fpsByHeight = new Map<number, number>()
  for (const f of formats) {
    const height = Math.min(Number(f.height) || 0, Number(f.width) || Infinity)
    if (height > 0 && f.vcodec !== 'none') fpsByHeight.set(height, Math.max(fpsByHeight.get(height) ?? 0, Math.round(Number(f.fps) || 0)))
  }
  const qualities = [...fpsByHeight].map(([height, fps]) => ({ height, fps })).sort((a, b) => b.height - a.height)
  const largest = formats.reduce<{ width: number; height: number }>((best, f) => {
    const size = { width: Number(f.width) || 0, height: Number(f.height) || 0 }
    return size.width * size.height > best.width * best.height ? size : best
  }, { width: 0, height: 0 })
  return {
    title: text('title') || t('Без назви'),
    channel: text('channel') || text('uploader'),
    durationSec: typeof data.duration === 'number' ? data.duration : null,
    thumbnail: text('thumbnail').startsWith('https://') ? text('thumbnail') : null,
    maxHeight: qualities[0]?.height ?? null,
    qualities,
    vertical: largest.height > largest.width,
    chapters: ranges('chapters').map(({ startSec, endSec, raw }) => ({ startSec, endSec, title: String(raw.title ?? '') })),
    heatmap: ranges('heatmap').map(({ startSec, endSec, raw }) => ({ startSec, endSec, value: Number(raw.value) || 0 }))
  }
}

export interface ExplainedError {
  message: string
  /** Помилка повториться на кожному кліпі, тому немає сенсу продовжувати чергу. */
  fatal: boolean
  code?: ErrorCode
}

const KNOWN_ERRORS: [RegExp, TextKey, boolean, ErrorCode?][] = [
  [/no space left|not enough space|enospc|there is not enough space on the disk/i, 'На диску закінчилося місце', true],
  [/could not copy .*cookie|permission denied.*cookies/i, 'Браузер блокує файл cookies. Повністю закрийте його або оберіть Firefox', true, 'auth'],
  [/failed to decrypt|dpapi/i, 'Chrome та Edge шифрують cookies, і yt-dlp не може їх прочитати. Увійдіть у YouTube через Firefox і оберіть його', true, 'auth'],
  [/could not find .*cookies database/i, 'У вибраному браузері не знайдено cookies. Оберіть інший браузер', true, 'auth'],
  [/confirm you.?re not a bot/i, 'YouTube просить підтвердити, що ви не бот. Увімкніть «Cookies з браузера»', true, 'auth'],
  [/http error 429|too many requests/i, 'YouTube тимчасово обмежив запити. Збільште паузу між кліпами й спробуйте пізніше', true, 'network'],
  [/confirm your age|age.?restricted/i, 'Відео має вікове обмеження. Увімкніть «Cookies з браузера»', false, 'auth'],
  [/private video/i, 'Це приватне відео', false, 'gone'],
  [/video unavailable|has been removed|no longer available/i, 'Відео недоступне або видалене', false, 'gone'],
  [/members.?only|join this channel/i, 'Відео лише для спонсорів каналу. Потрібні cookies вашого браузера', false, 'auth'],
  [/http error 403|403 forbidden/i, 'YouTube відхилив запит (403). Оновіть yt-dlp і спробуйте ще раз', false, 'network'],
  [/requested format is not available|only images are available/i, 'Немає доступного відеоформату. Оновіть yt-dlp та перевірте, чи встановлено Deno', false, 'deno'],
  [/ffmpeg (is )?not (found|installed)|ffmpeg could not be found/i, 'Не знайдено ffmpeg. Перевірте шлях у налаштуваннях', true],
  [/getaddrinfo|failed to resolve|name resolution|network is unreachable|no route to host/i, 'Немає з’єднання з інтернетом', true, 'network'],
  [/timed out|connection (was )?(reset|aborted)|incompleteread/i, 'З’єднання обірвалося. Спробуйте докачати кліп', false, 'network']
]

export function explainError(lines: string[]): ExplainedError {
  const text = lines.join('\n')
  for (const [pattern, message, fatal, code] of KNOWN_ERRORS) if (pattern.test(text)) return { message: t(message), fatal, code }
  const last = lines.findLast((line) => /^error/i.test(line)) ?? lines.at(-1) ?? ''
  return { message: last.replace(/^ERROR:\s*/i, '').slice(0, 300) || t('Невідома помилка, подробиці в лозі'), fatal: false }
}

/** ffmpeg закінчує загальним «Conversion failed!», а справжня причина стоїть вище. */
export function explainFfmpegError(lines: string[]): ExplainedError {
  const useful = lines.filter((line) => !/^[a-z0-9_]+=|conversion failed/i.test(line))
  const cause = useful.find((line) => /error|invalid|cannot|unable|unsupported|not supported|no capable|no such/i.test(line))
  return explainError(cause ? [...useful, cause] : useful)
}
