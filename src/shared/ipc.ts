import type { AiProvider, AiStatus, Analysis, AnalysisParams, PhotoMatch } from './ai'
import type {
  AppEvent,
  AppSnapshot,
  CleanupPreview,
  DeleteMode,
  DiskInfo,
  DownloadOptions,
  Environment,
  ErrorCode,
  Project,
  ProjectStatus,
  Quality,
  Settings,
  StreamFailure,
  StreamInfo,
  StreamRequest
} from './types'

/** Єдиний контракт між main і renderer. Preload і main типізуються звідси. */
export interface ClipVaultApi {
  getSnapshot(): AppSnapshot
  getDiskInfo(): DiskInfo
  checkEnvironment(): Environment

  updateSettings(patch: Partial<Settings>): Settings
  checkForUpdates(): void
  installUpdate(): void
  pickFolder(current: string): string | null
  pickExecutable(title: string): string | null
  copyText(text: string): void

  createProject(input: { name: string; note: string; folder: string | null }): Project
  /** Створює проєкт одразу з відео. Назву візьме з YouTube, щойно та стане відома. */
  quickStart(url: string): { projectId: string; sourceId: string }
  updateProject(id: string, patch: { name?: string; note?: string; status?: ProjectStatus }): void
  updateOptions(id: string, patch: Partial<DownloadOptions>): void
  duplicateProject(id: string): Project
  deleteProject(id: string, mode: DeleteMode): void
  rescanProject(id: string): void
  openProjectFolder(id: string): void

  addSource(projectId: string, url: string): void
  updateSource(projectId: string, sourceId: string, patch: { url?: string; timecodes?: string }): void
  removeSource(projectId: string, sourceId: string): void
  /** fresh: запитати YouTube знову, навіть якщо дані щойно отримано. */
  fetchMeta(projectId: string, sourceId: string, fresh?: boolean): void
  cancelMeta(sourceId: string): void
  /** Прямі потоки YouTube через локальний проксі. */
  resolveStream(request: StreamRequest): StreamInfo
  /** Чому потік перестав іти: сам плеєр код відповіді сервера не бачить. */
  checkStream(playerId: string): StreamFailure | null
  releaseStream(playerId: string): void
  /** Завантажує легку копію відео для розмітки. Завершується, коли її можна відтворювати. */
  preparePreview(projectId: string, sourceId: string): void
  cancelPreview(): void
  downloadAudio(projectId: string, sourceId: string): void

  selectClips(projectId: string, clips: { sourceId: string; clipId: string }[], selected: boolean): void
  /** Качає позначені кліпи: лише ті, яких ще немає, або всі. */
  startDownloads(projectId: string, mode: 'missing' | 'all'): number
  /** Без quality діє якість із налаштувань проєкту. */
  retryClip(projectId: string, sourceId: string, clipId: string, quality?: Quality): void
  stopDownloads(projectId: string): void

  openClip(projectId: string, sourceId: string, clipId: string): void
  revealClip(projectId: string, sourceId: string, clipId: string): void
  deleteClip(projectId: string, sourceId: string, clipId: string): void
  dragClips(projectId: string, clips: { sourceId: string; clipId: string }[]): void
  /** Повертає ім'я збереженого PNG. */
  saveFrame(projectId: string, sourceId: string, clipId: string, timeMs: number): string
  mergeClips(projectId: string): void
  cancelTask(): void

  /** key: null означає «візьми з буфера обміну». Збережений ключ назад ніколи не повертається. */
  connectAi(input: { provider: AiProvider; key: string | null; baseUrl: string; model: string }): AiStatus
  disconnectAi(provider: AiProvider): AiStatus
  setAiRoles(roles: { main: AiProvider | null; second: AiProvider | null }): AiStatus
  openKeyPage(provider: AiProvider): void
  /** Лише так чи ні: сам вміст буфера renderer не отримує. */
  clipboardHasKey(provider: AiProvider): boolean
  getAnalysis(videoId: string): Analysis | null
  /** Починає розбір або продовжує перерваний. Перебіг приходить подіями. */
  startAnalysis(projectId: string, sourceId: string, params: AnalysisParams, fresh: boolean): void
  stopAnalysis(): void
  clearAnalysis(videoId: string): void
  /** Перепризначає кадри: наявна група, нова назва або null, щоб повернути відповідь ШІ. */
  assignShots(videoId: string, shotIds: number[], target: { key: string } | { label: string } | null): void
  /** Просить обрати 1–3 фото. null, якщо вікно вибору закрили. */
  findCarByPhoto(videoId: string): PhotoMatch | null

  previewCleanup(projectIds: string[]): CleanupPreview
  cleanup(projectIds: string[], mode: DeleteMode): void
}

export type Channel = keyof ClipVaultApi

// Record змушує компілятор перевірити, що жоден канал не пропущено.
const channelMap: Record<Channel, true> = {
  getSnapshot: true,
  getDiskInfo: true,
  checkEnvironment: true,
  updateSettings: true,
  checkForUpdates: true,
  installUpdate: true,
  pickFolder: true,
  pickExecutable: true,
  copyText: true,
  createProject: true,
  quickStart: true,
  updateProject: true,
  updateOptions: true,
  duplicateProject: true,
  deleteProject: true,
  rescanProject: true,
  openProjectFolder: true,
  addSource: true,
  updateSource: true,
  removeSource: true,
  fetchMeta: true,
  cancelMeta: true,
  resolveStream: true,
  checkStream: true,
  releaseStream: true,
  preparePreview: true,
  cancelPreview: true,
  downloadAudio: true,
  selectClips: true,
  startDownloads: true,
  retryClip: true,
  stopDownloads: true,
  openClip: true,
  revealClip: true,
  deleteClip: true,
  dragClips: true,
  saveFrame: true,
  mergeClips: true,
  cancelTask: true,
  connectAi: true,
  disconnectAi: true,
  setAiRoles: true,
  openKeyPage: true,
  clipboardHasKey: true,
  getAnalysis: true,
  startAnalysis: true,
  stopAnalysis: true,
  clearAnalysis: true,
  assignShots: true,
  findCarByPhoto: true,
  previewCleanup: true,
  cleanup: true
}

export const CHANNELS = Object.keys(channelMap) as Channel[]
export const CHANNEL_PREFIX = 'clipvault:'
export const EVENT_CHANNEL = 'clipvault:event'

/** Помилки передаються як дані: Electron інакше додає до тексту технічний префікс. */
export type Result<T> = { ok: true; data: T } | { ok: false; error: string; code?: ErrorCode }

export type ApiHandlers = {
  [K in Channel]: (
    ...args: Parameters<ClipVaultApi[K]>
  ) => ReturnType<ClipVaultApi[K]> | Promise<ReturnType<ClipVaultApi[K]>>
}

export type BridgeApi = {
  [K in Channel]: (...args: Parameters<ClipVaultApi[K]>) => Promise<Result<ReturnType<ClipVaultApi[K]>>>
}

export interface Bridge {
  api: BridgeApi
  onEvent(listener: (event: AppEvent) => void): () => void
}
