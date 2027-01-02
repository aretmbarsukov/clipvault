import { t } from '@shared/i18n'
import { randomUUID } from 'node:crypto'
import { DEFAULT_PARAMS, REASONS, type AiProvider, type AnalysisParams, type Cut, type Mark } from '@shared/ai'
import { CODEC_MIME, type CodecSupport } from '@shared/codecs'
import { DEFAULT_EXPORT, syncSlots, type EdlSlot, type ExportOptions, type Montage } from '@shared/edl'
import { parseTimecodes } from '@shared/timecodes'
import type { DownloadScope } from '@shared/forecast'
import { QUALITIES, type DownloadWish } from '@shared/quality'
import { DEFAULT_OPTIONS, type Clip, type ClipOrigin, type DownloadOptions, type EncoderId, type MediaInfo, type Project, type RenderResult, type Settings, type Source, type StreamRequest, type VideoMeta } from '@shared/types'

const QUALITY_VALUES = QUALITIES.map((q) => q.value)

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
    quality: oneOf(raw.quality, QUALITY_VALUES, base.quality),
    fpsCap: oneOf(raw.fpsCap, ['auto', '30', '60'], base.fpsCap),
    // До 1.8 замість режиму кольору були два перемикачі.
    color: oneOf(raw.color, ['sdr', 'native', 'hdr'], raw.preferSdr === false && raw.keepHdr !== false ? 'hdr' : base.color),
    frame: oneOf(raw.frame, ['original', 'crop', 'blur'], base.frame),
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
    proxyQuality: oneOf(raw.proxyQuality, ['480', '720'], base.proxyQuality),
    defaults: toOptions(raw.defaults, base.defaults),
    exportDefaults: toExport(raw.exportDefaults, base.exportDefaults)
  }
}

function toMeta(value: unknown): VideoMeta | null {
  if (!isObject(value)) return null
  return {
    title: str(value.title),
    channel: str(value.channel),
    durationSec: typeof value.durationSec === 'number' ? value.durationSec : null,
    thumbnail: str(value.thumbnail) || null,
    vertical: bool(value.vertical, false),
    streams: list(value.streams)
      .map((raw) => ({
        id: str(raw.id),
        width: num(raw.width),
        height: num(raw.height),
        fps: num(raw.fps),
        codec: oneOf(raw.codec, ['h264', 'vp9', 'av1', 'other'], 'other'),
        range: oneOf(raw.range, ['SDR', 'HLG', 'PQ'], 'SDR'),
        bytes: num(raw.bytes) || null
      }))
      .filter((stream) => stream.id && stream.width > 0 && stream.height > 0),
    audioBytes: num(value.audioBytes) || null,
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

const ENCODER_IDS = ['cpu', 'nvenc', 'amf', 'qsv'] as const
const toEncoder = (value: unknown): EncoderId | null => ENCODER_IDS.find((id) => id === value) ?? null

function toOrigin(value: unknown): ClipOrigin | null {
  if (!isObject(value) || !num(value.tier)) return null
  return {
    tier: num(value.tier),
    fps: num(value.fps),
    hdr: bool(value.hdr, false),
    wanted: oneOf(value.wanted, QUALITY_VALUES, 'best'),
    from: oneOf(value.from, ['youtube', 'proxy'], 'youtube'),
    tone: oneOf(value.tone, ['none', 'zscale', 'plain'], 'none'),
    synced: bool(value.synced, true),
    encoder: toEncoder(value.encoder),
    failedEncoder: toEncoder(value.failedEncoder)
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
    origin: toOrigin(raw.origin),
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

export function toWish(value: unknown): Partial<DownloadWish> {
  const raw = isObject(value) ? value : {}
  const quality = QUALITY_VALUES.find((q) => q === raw.quality)
  const fpsCap = (['auto', '30', '60'] as const).find((f) => f === raw.fpsCap)
  const color = (['sdr', 'native', 'hdr'] as const).find((c) => c === raw.color)
  return { ...(quality && { quality }), ...(fpsCap && { fpsCap }), ...(color && { color }) }
}

export function toScope(value: unknown): DownloadScope {
  const raw = isObject(value) ? value : {}
  if (raw.kind === 'cut') return { kind: 'cut', sourceId: str(raw.sourceId) }
  if (raw.kind === 'clip') return { kind: 'clip', sourceId: str(raw.sourceId), clipId: str(raw.clipId) }
  return { kind: raw.kind === 'all' ? 'all' : 'missing' }
}

export function toExport(value: unknown, base: ExportOptions = DEFAULT_EXPORT): ExportOptions {
  const raw = isObject(value) ? value : {}
  return {
    size: oneOf(raw.size, ['1080', '1440', '2160', 'source'], base.size),
    fps: oneOf(raw.fps, ['auto', '30', '60'], base.fps),
    aspect: oneOf(raw.aspect, ['9:16', '16:9'], base.aspect),
    fit: oneOf(raw.fit, ['crop', 'blur'], base.fit),
    bitrate: oneOf(raw.bitrate, ['tiktok', 'high', 'custom'], base.bitrate),
    customMbps: Math.min(200, Math.max(2, num(raw.customMbps, base.customMbps))),
    sound: oneOf(raw.sound, ['both', 'music', 'original'], base.sound),
    duck: bool(raw.duck, base.duck)
  }
}

const MIN_SLOT_SEC = 0.1

/** Порядок, межі, швидкість і видимість приходять ззовні, а от склад і відео слота змінити не можна. */
export function toSlots(value: unknown, known: EdlSlot[], sources: Source[]): EdlSlot[] {
  const byId = new Map(known.map((slot) => [slot.id, slot]))
  const slots = list(value).flatMap((raw): EdlSlot[] => {
    const slot = byId.get(str(raw.id))
    if (!slot) return []
    byId.delete(slot.id)
    const limit = sources.find((s) => s.id === slot.sourceId)?.meta?.durationSec ?? Infinity
    const ms = (x: number): number => Math.round(Math.min(limit, Math.max(0, x)) * 1000) / 1000
    const [sourceStart, sourceEnd] = [ms(num(raw.sourceStart, slot.sourceStart)), ms(num(raw.sourceEnd, slot.sourceEnd))]
    const range = sourceEnd - sourceStart >= MIN_SLOT_SEC ? { sourceStart, sourceEnd } : {}
    return [{ ...slot, ...range, speed: raw.speed === 0.5 ? 0.5 : 1, enabled: bool(raw.enabled, slot.enabled) }]
  })
  return [...slots, ...byId.values()]
}

function toMontage(value: unknown): Montage {
  const raw = isObject(value) ? value : {}
  const music = isObject(raw.music) && str(raw.music.path) ? { path: str(raw.music.path), name: str(raw.music.name) } : null
  const slots = list(raw.slots)
    .filter((s) => str(s.id) && str(s.videoId) && num(s.sourceEnd) > num(s.sourceStart))
    .map((s): EdlSlot => ({
      id: str(s.id),
      sourceId: str(s.sourceId),
      clipId: str(s.clipId),
      videoId: str(s.videoId),
      sourceStart: num(s.sourceStart),
      sourceEnd: num(s.sourceEnd),
      speed: s.speed === 0.5 ? 0.5 : 1,
      enabled: bool(s.enabled, true)
    }))
  return { slots, export: toExport(raw.export), music }
}

const toRenders = (value: unknown): RenderResult[] =>
  list(value).flatMap((raw) => {
    const media = toMedia(raw.media)
    if (!media || !str(raw.fileName)) return []
    return [
      {
        id: str(raw.id),
        createdAt: str(raw.createdAt),
        fileName: str(raw.fileName),
        sizeBytes: num(raw.sizeBytes),
        media,
        mbps: num(raw.mbps),
        durationSec: num(raw.durationSec),
        encoder: toEncoder(raw.encoder) ?? 'cpu',
        failedEncoder: toEncoder(raw.failedEncoder),
        sources: list(raw.sources).map((s) => ({
          tier: num(s.tier),
          fps: num(s.fps),
          hdr: bool(s.hdr, false),
          tone: oneOf(s.tone, ['none', 'zscale', 'plain'], 'none'),
          from: oneOf(s.from, ['youtube', 'proxy'], 'youtube'),
          missed: QUALITY_VALUES.find((q) => q === s.missed) ?? null,
          count: num(s.count, 1)
        }))
      }
    ]
  })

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
      montage: toMontage(p.montage),
      renders: toRenders(p.renders),
      stats: isObject(p.stats) ? { bytes: num(p.stats.bytes), files: num(p.stats.files) } : { bytes: 0, files: 0 }
    }))
    .map((project) => ({ ...project, montage: { ...project.montage, slots: syncSlots(project.montage.slots, project.sources) } }))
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
      ...(clip ?? { status: 'idle' as const, fileName: null, sizeBytes: 0, error: null, media: null, origin: null, selected: true }),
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
