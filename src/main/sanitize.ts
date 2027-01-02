import { t } from '@shared/i18n'
import { randomUUID } from 'node:crypto'
import { DEFAULT_PARAMS, REASONS, type AiProvider, type AnalysisParams, type Cut, type Mark } from '@shared/ai'
import { CODEC_MIME, type CodecSupport } from '@shared/codecs'
import { parseTimecodes } from '@shared/timecodes'
import { DEFAULT_OPTIONS, type Clip, type DownloadOptions, type MediaInfo, type Project, type Settings, type Source, type StreamRequest, type VideoMeta } from '@shared/types'

type Raw = Record<string, unknown>

const isObject = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value)
const str = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback)
const num = (value: unknown, fallback = 0): number => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)
const bool = (value: unknown, fallback: boolean): boolean => (typeof value === 'boolean' ? value : fallback)
const oneOf = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(value as T) ? (value as T) : fallback
const list = (value: unknown): Raw[] => (Array.isArray(value) ? value.filter(isObject) : [])

/** Дані з диска та з renderer проходять через ці функції, тож далі типам можна вірити. */
export function toOptions(value: unknown, base: DownloadOptions = DEFAULT_OPTIONS): DownloadOptions {
  const raw = isObject(value) ? value : {}
  return {
    quality: oneOf(raw.quality, ['2160', '1440', '1080', 'best'], base.quality),
    frame: oneOf(raw.frame, ['original', 'crop', 'blur'], base.frame),
    preferSdr: bool(raw.preferSdr, base.preferSdr),
    keepHdr: bool(raw.keepHdr, base.keepHdr),
    precise: bool(raw.precise, base.precise),
    h264: bool(raw.h264, base.h264),
    noAudio: bool(raw.noAudio, base.noAudio),
    carFolders: bool(raw.carFolders, base.carFolders),
    cookies: oneOf(raw.cookies, ['none', 'chrome', 'edge', 'firefox'], base.cookies),
    pauseSec: Math.min(120, Math.max(0, num(raw.pauseSec, base.pauseSec)))
  }
}

export function toSettings(value: unknown, base: Settings): Settings {
  const raw = isObject(value) ? value : {}
  return {
    language: oneOf(raw.language, ['uk', 'ru'], base.language),
    rootDir: str(raw.rootDir).trim() || base.rootDir,
    ytDlpPath: str(raw.ytDlpPath, base.ytDlpPath).trim(),
    ffmpegPath: str(raw.ffmpegPath, base.ffmpegPath).trim(),
    encoder: oneOf(raw.encoder, ['auto', 'cpu', 'amf', 'nvenc', 'qsv'], base.encoder),
    markMode: oneOf(raw.markMode, ['player', 'text'], base.markMode),
    previewQuality: oneOf(raw.previewQuality, ['360', '480', '720', '1080'], base.previewQuality),
    cleanProxy: bool(raw.cleanProxy, base.cleanProxy),
    defaults: toOptions(raw.defaults, base.defaults)
  }
}

function toMeta(value: unknown): VideoMeta | null {
  if (!isObject(value)) return null
  return {
    title: str(value.title),
    channel: str(value.channel),
    durationSec: typeof value.durationSec === 'number' ? value.durationSec : null,
    thumbnail: str(value.thumbnail) || null,
    maxHeight: typeof value.maxHeight === 'number' ? value.maxHeight : null,
    vertical: bool(value.vertical, false),
    qualities: list(value.qualities).map((q) => ({ height: num(q.height), fps: num(q.fps) })),
    chapters: list(value.chapters).map((c) => ({ startSec: num(c.startSec), endSec: num(c.endSec), title: str(c.title) })),
    heatmap: list(value.heatmap).map((p) => ({ startSec: num(p.startSec), endSec: num(p.endSec), value: num(p.value) }))
  }
}

function toMedia(value: unknown): MediaInfo | null {
  if (!isObject(value) || !str(value.codec)) return null
  return {
    width: num(value.width),
    height: num(value.height),
    codec: str(value.codec),
    bitDepth: num(value.bitDepth, 8),
    fps: num(value.fps),
    hdr: value.hdr === 'HLG' || value.hdr === 'PQ' ? value.hdr : null,
    audioCodec: str(value.audioCodec) || null
  }
}

function toClip(raw: Raw): Clip {
  const fileName = str(raw.fileName) || null
  const status = oneOf(raw.status, ['idle', 'done', 'error'], 'idle')
  return {
    id: str(raw.id),
    startMs: num(raw.startMs),
    endMs: num(raw.endMs),
    label: str(raw.label),
    number: num(raw.number, 1),
    // Черга не переживає перезапуск: незавершені кліпи знову чекають на старт.
    status: fileName ? 'done' : status === 'error' ? 'error' : 'idle',
    fileName,
    sizeBytes: num(raw.sizeBytes),
    error: !fileName && status === 'error' ? str(raw.error) || null : null,
    media: toMedia(raw.media),
    colorWarning: bool(raw.colorWarning, false),
    orphan: bool(raw.orphan, false),
    selected: bool(raw.selected, true)
  }
}

function toSource(raw: Raw): Source {
  return syncClips({
    id: str(raw.id) || randomUUID(),
    url: str(raw.url),
    videoId: str(raw.videoId) || null,
    meta: toMeta(raw.meta),
    timecodes: str(raw.timecodes),
    clips: list(raw.clips).map(toClip)
  })
}

export function toProjects(value: unknown): Project[] {
  const raw = isObject(value) ? list(value.projects) : []
  const now = new Date().toISOString()
  return raw
    .filter((p) => str(p.id) && str(p.folder))
    .map((p) => ({
      id: str(p.id),
      name: str(p.name) || t('Без назви'),
      autoName: bool(p.autoName, false),
      folder: str(p.folder),
      ownsFolder: bool(p.ownsFolder, false),
      status: oneOf(p.status, ['active', 'done', 'cleaned'], 'active'),
      note: str(p.note),
      createdAt: str(p.createdAt, now),
      updatedAt: str(p.updatedAt, now),
      options: toOptions(p.options),
      sources: list(p.sources).map(toSource),
      stats: isObject(p.stats) ? { bytes: num(p.stats.bytes), files: num(p.stats.files) } : { bytes: 0, files: 0 }
    }))
}

const PROVIDERS: AiProvider[] = ['gemini', 'openrouter', 'custom']
export const toProvider = (value: unknown): AiProvider | null => (PROVIDERS.includes(value as AiProvider) ? (value as AiProvider) : null)

export function toAnalysisParams(value: unknown): AnalysisParams {
  const raw = isObject(value) ? value : {}
  return {
    sceneThreshold: Math.min(40, Math.max(3, num(raw.sceneThreshold, DEFAULT_PARAMS.sceneThreshold))),
    review: bool(raw.review, DEFAULT_PARAMS.review)
  }
}

export function toMark(value: unknown): Mark | null {
  if (!isObject(value)) return null
  const kind = oneOf(value.kind, ['kept', 'top', 'dropped'], 'kept')
  return { kind, reason: kind === 'dropped' && REASONS.includes(value.reason as never) ? (value.reason as Mark['reason']) : null }
}

export const toShotIds = (value: unknown): number[] => (Array.isArray(value) ? value.filter((id): id is number => Number.isInteger(id)) : [])

/** Межі, затверджене й ручні правки веде main, тож із renderer приходить лише склад нарізки. */
export const toCut = (value: unknown): Cut => ({
  clips: list(isObject(value) ? value.clips : null).map((c) => ({ id: str(c.id), shotIds: toShotIds(c.shotIds), startMs: num(c.startMs), endMs: num(c.endMs) })),
  trims: {},
  approved: null
})

const isBusy = (clip: Clip): boolean => ['queued', 'downloading', 'converting', 'checking'].includes(clip.status)

export function toStreamRequest(value: unknown): StreamRequest {
  const raw = isObject(value) ? value : {}
  const support = isObject(raw.support) ? raw.support : {}
  return {
    playerId: str(raw.playerId),
    projectId: str(raw.projectId),
    sourceId: str(raw.sourceId),
    quality: oneOf(raw.quality, ['360', '480', '720', '1080'], '720'),
    support: Object.fromEntries(Object.keys(CODEC_MIME).map((key) => [key, support[key] === true])) as CodecSupport,
    exclude: Array.isArray(raw.exclude) ? raw.exclude.filter((id) => typeof id === 'string') : [],
    refresh: raw.refresh === true
  }
}

/** Узгоджує кліпи з текстом таймкодів, зберігаючи стан і файли тих, що вже є. */
export function syncClips(source: Source): Source {
  const { segments } = parseTimecodes(source.timecodes, source.meta?.durationSec ?? null)
  const existing = new Map(source.clips.map((clip) => [clip.id, clip]))
  const clips: Clip[] = segments.map((segment, index) => {
    const clip = existing.get(segment.id)
    existing.delete(segment.id)
    return {
      ...(clip ?? { status: 'idle' as const, fileName: null, sizeBytes: 0, error: null, media: null, colorWarning: false, selected: true }),
      id: segment.id,
      startMs: segment.startMs,
      endMs: segment.endMs,
      label: segment.label,
      number: index + 1,
      orphan: false
    }
  })
  // Рядок прибрали, але файл ще на диску: лишаємо кліп видимим, щоб його можна було видалити.
  for (const clip of existing.values()) if (clip.fileName || isBusy(clip)) clips.push({ ...clip, orphan: true })
  return { ...source, clips }
}
