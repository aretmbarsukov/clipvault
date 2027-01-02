import type { AiMemory, AiStatus, Analysis, AnalysisRun } from './ai'
import type { CodecSupport } from './codecs'

export type Quality = '2160' | '1440' | '1080' | 'best'
export type CookiesBrowser = 'none' | 'chrome' | 'edge' | 'firefox'
export type ProjectStatus = 'active' | 'done' | 'cleaned'
export type ClipStatus = 'idle' | 'queued' | 'downloading' | 'converting' | 'checking' | 'done' | 'error'
/** crop: обрізати до 9:16 по центру; blur: увесь кадр на розмитому фоні 9:16. */
export type FrameFormat = 'original' | 'crop' | 'blur'
export type EncoderId = 'cpu' | 'nvenc' | 'amf' | 'qsv'
export type EncoderChoice = 'auto' | EncoderId
export type DeleteMode = 'trash' | 'permanent'
/** Якість перегляду в плеєрі. На завантаження не впливає. */
export type PreviewQuality = '360' | '480' | '720' | '1080'
/** Як відмічати моменти: у плеєрі чи старим текстовим полем. */
export type MarkMode = 'player' | 'text'
/** auth: потрібен вхід (cookies); gone: відео приватне чи видалене; format: у цій збірці нічого відтворити. */
export type ErrorCode = 'auth' | 'ytdlp' | 'deno' | 'gone' | 'network' | 'format'
/** Чому YouTube не віддав потік: expired означає, що підписана адреса більше не діє. */
export type StreamFailure = 'expired' | 'network'

export interface DownloadOptions {
  quality: Quality
  frame: FrameFormat
  /** Брати SDR-потік, якщо він є. */
  preferSdr: boolean
  /** Діє лише без preferSdr: не перекодовувати HDR, навіть якщо ввімкнено h264. */
  keepHdr: boolean
  /** Точна порізка: запас під час завантаження, потім різ на локальному файлі. */
  precise: boolean
  /** Гарантувати H.264 8-bit SDR + AAC на виході. */
  h264: boolean
  noAudio: boolean
  /** Розкладати готові кліпи по підпапках за машиною з AI-розбору. */
  carFolders: boolean
  cookies: CookiesBrowser
  pauseSec: number
}

export type Language = 'uk' | 'ru'

export interface Settings {
  language: Language
  rootDir: string
  /** Порожній рядок означає «шукати в PATH». */
  ytDlpPath: string
  ffmpegPath: string
  encoder: EncoderChoice
  markMode: MarkMode
  previewQuality: PreviewQuality
  /** Прибирати легку копію, щойно вся затверджена нарізка скачалася. */
  cleanProxy: boolean
  defaults: DownloadOptions
}

/** Властивості готового файлу за даними ffprobe. */
export interface MediaInfo {
  width: number
  height: number
  codec: string
  bitDepth: number
  fps: number
  hdr: 'HLG' | 'PQ' | null
  audioCodec: string | null
}

export interface Clip {
  /** `<startMs>-<endMs>`, унікальний у межах джерела. */
  id: string
  startMs: number
  endMs: number
  label: string
  number: number
  status: ClipStatus
  fileName: string | null
  sizeBytes: number
  error: string | null
  media: MediaInfo | null
  /** HDR переведено у 8 біт без tone mapping, тож кольори варто перевірити. */
  colorWarning: boolean
  /** Файл є, але рядка в списку таймкодів уже немає. */
  orphan: boolean
  /** Позначено для «Скачати обрані». */
  selected: boolean
}

export interface VideoChapter {
  startSec: number
  endSec: number
  title: string
}

export interface HeatPoint {
  startSec: number
  endSec: number
  value: number
}

export interface VideoMeta {
  title: string
  channel: string
  durationSec: number | null
  thumbnail: string | null
  maxHeight: number | null
  /** Наявні якості від найвищої та найбільший fps кожної. height це менша сторона кадру. */
  qualities: { height: number; fps: number }[]
  vertical: boolean
  chapters: VideoChapter[]
  /** Графік «найчастіше переглядають» з YouTube, значення від 0 до 1. */
  heatmap: HeatPoint[]
}

export interface Source {
  id: string
  url: string
  videoId: string | null
  meta: VideoMeta | null
  timecodes: string
  clips: Clip[]
}

export interface FolderStats {
  bytes: number
  files: number
}

export interface Project {
  id: string
  name: string
  /** Назву ще не змінювали вручну, тож її замінить назва відео. */
  autoName: boolean
  folder: string
  /** false, якщо папку вказав користувач: таку папку застосунок ніколи не видаляє. */
  ownsFolder: boolean
  status: ProjectStatus
  note: string
  createdAt: string
  updatedAt: string
  options: DownloadOptions
  sources: Source[]
  stats: FolderStats
}

export interface ToolStatus {
  ok: boolean
  version: string | null
  detail: string | null
}

export interface Environment {
  ytDlp: ToolStatus
  ffmpeg: ToolStatus
  deno: ToolStatus
  /** Енкодер, який справді працює на цьому комп'ютері з поточним вибором. */
  encoder: EncoderId | null
  toneMapping: boolean
}

export interface QueueState {
  activeProjectId: string | null
  /** Скільки кліпів ще не оброблено, включно з поточним. */
  remaining: Record<string, number>
}

export interface CleanupPreview {
  files: number
  bytes: number
  /** Файли в папках, які створив не ClipVault: вони не видаляються. */
  foreignFiles: number
  projects: { id: string; name: string; files: number; bytes: number }[]
}

export interface DiskInfo {
  freeBytes: number | null
}

export interface UpdateState {
  currentVersion: string
  /** unsupported: portable-версія або запуск із коду, вони не оновлюються самі. */
  status: 'unsupported' | 'idle' | 'checking' | 'downloading' | 'ready' | 'error'
  newVersion: string | null
}

/** Окрема довга дія над проєктом: склейка або завантаження звуку. */
export interface TaskState {
  projectId: string
  label: string
  percent: number | null
}

export interface AppSnapshot {
  task: TaskState | null
  update: UpdateState
  settings: Settings
  projects: Project[]
  queue: QueueState
  ai: AiStatus
  analysisRuns: AnalysisRun[]
  memory: AiMemory
  /** Повідомлення про відновлення даних, якщо файл було пошкоджено. */
  notice: string | null
}

export interface StreamRequest {
  /** Плеєр, який просить потік. Новий запит того самого плеєра скасовує попередній. */
  playerId: string
  projectId: string
  sourceId: string
  quality: PreviewQuality
  support: CodecSupport
  /** Формати, які вже не вдалося відтворити. */
  exclude: string[]
  /** Старі адреси протухли: потрібні нові. */
  refresh: boolean
}

export interface StreamInfo {
  videoUrl: string
  /** null, якщо звук уже у відеопотоці або його немає. */
  audioUrl: string | null
  videoFormat: string
  audioFormat: string | null
  height: number
  fps: number
  hasSound: boolean
  durationSec: number | null
}

export interface LogLine {
  text: string
  /** Рядок прогресу: замінює попередній рядок прогресу, а не додається. */
  transient: boolean
}

export type AppEvent =
  | { type: 'project'; project: Project }
  | { type: 'projectRemoved'; id: string }
  | { type: 'progress'; projectId: string; sourceId: string; clipId: string; percent: number }
  | { type: 'queue'; queue: QueueState }
  | { type: 'update'; update: UpdateState }
  | { type: 'task'; task: TaskState | null }
  | { type: 'preview'; videoId: string; percent: number }
  | { type: 'analysis'; analysis: Analysis }
  | { type: 'analysisRun'; run: AnalysisRun }
  | { type: 'memory'; memory: AiMemory }
  | { type: 'log'; lines: LogLine[] }
  | { type: 'toast'; kind: 'success' | 'error' | 'info'; message: string }

export const DEFAULT_OPTIONS: DownloadOptions = {
  quality: '2160',
  frame: 'original',
  preferSdr: true,
  keepHdr: true,
  precise: true,
  h264: true,
  noAudio: false,
  carFolders: false,
  cookies: 'none',
  pauseSec: 1
}

export const QUALITIES: { value: Quality; label: string }[] = [
  { value: '2160', label: '4K (2160p)' },
  { value: '1440', label: '2K (1440p)' },
  { value: '1080', label: 'Full HD (1080p)' },
  { value: 'best', label: 'Найкраща' }
]

export const PREVIEW_QUALITIES: { value: PreviewQuality; label: string }[] = [
  { value: '360', label: '360p' },
  { value: '480', label: '480p' },
  { value: '720', label: '720p' },
  { value: '1080', label: '1080p' }
]

export const MARK_MODES: { value: MarkMode; label: string }[] = [
  { value: 'player', label: 'У плеєрі' },
  { value: 'text', label: 'Текстом' }
]

export const COOKIES: { value: CookiesBrowser; label: string }[] = [
  { value: 'none', label: 'Вимкнено' },
  { value: 'chrome', label: 'Chrome' },
  { value: 'edge', label: 'Edge' },
  { value: 'firefox', label: 'Firefox' }
]

export const ENCODER_LABELS: Record<EncoderId, string> = {
  cpu: 'CPU (libx264)',
  amf: 'AMD AMF',
  nvenc: 'NVIDIA NVENC',
  qsv: 'Intel QuickSync'
}

export const ENCODERS: { value: EncoderChoice; label: string }[] = [
  { value: 'auto', label: 'Авто (GPU, якщо працює)' },
  { value: 'cpu', label: 'Лише CPU (libx264)' },
  { value: 'amf', label: ENCODER_LABELS.amf },
  { value: 'nvenc', label: ENCODER_LABELS.nvenc },
  { value: 'qsv', label: ENCODER_LABELS.qsv }
]

export const FRAMES: { value: FrameFormat; label: string }[] = [
  { value: 'original', label: 'Як в оригіналі' },
  { value: 'crop', label: '9:16, обрізати' },
  { value: 'blur', label: '9:16, розмитий фон' }
]

/** Назва кожної мови написана нею самою, тому не перекладається. */
export const LANGUAGES: { value: Language; label: string }[] = [
  { value: 'uk', label: 'Українська' },
  { value: 'ru', label: 'Русский' }
]
