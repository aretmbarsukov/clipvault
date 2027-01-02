import { t } from '@shared/i18n'
import { readFile, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, join } from 'node:path'
import { app, clipboard, dialog, shell, type BrowserWindow } from 'electron'
import type { AiProvider } from '@shared/ai'
import type { ApiHandlers } from '@shared/ipc'
import type { DownloadWish } from '@shared/quality'
import type { DeleteMode, LogLine, ProjectStatus, Settings } from '@shared/types'
import type { AiAccounts } from './ai/accounts'
import type { Analyzer } from './ai/analyzer'
import { approveCut, releaseProxies } from './ai/approve'
import type { MemoryStore } from './ai/memory'
import { AiError, KEY_PAGES, looksLikeKey } from './ai/providers'
import type { Conform } from './conform/conform'
import { clipPath } from './folders'
import { freeBytes, spaceMessage, type Forecaster } from './forecast'
import { writeFileAtomic } from './json-file'
import type { ClipRef, Projects } from './projects'
import type { ClipRequest } from './queue'
import type { DownloadQueue } from './queue'
import type { Previews } from './previews'
import { toAnalysisParams, toCut, toMark, toProvider, toScope, toSettings, toShotIds, toStreamRequest, toWish } from './sanitize'
import type { Streams } from './streams'
import type { Tasks } from './tasks'
import type { Capabilities } from './services/capabilities'
import type { Updater } from './updater'
import { checkEnvironment, validateExecutable } from './tools'
import type { Videos } from './videos'

interface Deps {
  projects: Projects
  queue: DownloadQueue
  capabilities: Capabilities
  updater: Updater
  tasks: Tasks
  conform: Conform
  forecaster: Forecaster
  previews: Previews
  videos: Videos
  streams: Streams
  accounts: AiAccounts
  analyzer: Analyzer
  memory: MemoryStore
  /** Новий ключ має власні ліміти, старі позначки більше не діють. */
  resetAiLimits: () => void
  /** Завершує процеси й зберігає дані перед виходом. */
  prepareQuit: () => Promise<void>
  window: () => BrowserWindow | null
  settings: { get: () => Settings; set: (next: Settings) => void }
  log: (line: LogLine) => void
  takeNotice: () => string | null
}

const text = (value: unknown): string => {
  if (typeof value !== 'string') throw new Error(t('Некоректний запит'))
  return value
}
/** Тридцять прикладів із кадрами займають близько мегабайта. */
const MAX_IMPORT = 8_000_000
const mode = (value: unknown): DeleteMode => (value === 'permanent' ? 'permanent' : 'trash')
const statuses: ProjectStatus[] = ['active', 'done', 'cleaned']

export function createHandlers(deps: Deps): ApiHandlers {
  const { projects, queue, settings, tasks, conform, forecaster, previews, videos, streams, accounts, analyzer, memory } = deps
  const metaRequests = new Map<string, AbortController>()

  const requireNoTask = (projectId: string): void => {
    if (tasks.isBusy(projectId)) throw new Error(t('Спершу дочекайтеся: {0}', tasks.state()?.label.toLowerCase()))
  }
  const videoIdOf = (projectId: string, sourceId: string): string => {
    const videoId = projects.get(projectId).sources.find((s) => s.id === sourceId)?.videoId
    if (!videoId) throw new Error(t('Вставте посилання на відео YouTube'))
    return videoId
  }

  const provider = (value: unknown): AiProvider => {
    const found = toProvider(value)
    if (!found) throw new Error(t('Некоректний запит'))
    return found
  }

  const requireIdle = (projectId: string): void => {
    if (queue.isBusy(projectId)) throw new Error(t('Спершу зупиніть завантаження цього проєкту'))
    requireNoTask(projectId)
  }

  const clipFile = async (projectId: string, ref: ClipRef): Promise<string> => {
    const found = projects.findClip(text(projectId), ref)
    if (!found?.clip.fileName) throw new Error(t('Файл не знайдено'))
    const path = clipPath(found.project, found.clip.fileName)
    if (await stat(path).catch(() => null)) return path
    await projects.rescan(projectId)
    throw new Error(t('Файл уже видалено з диска'))
  }

  const renderFile = async (projectId: string, renderId: string): Promise<string> => {
    const project = projects.get(text(projectId))
    const path = clipPath(project, project.renders.find((r) => r.id === renderId)?.fileName ?? '')
    if (await stat(path).catch(() => null)) return path
    await projects.rescan(projectId)
    throw new Error(t('Файл уже видалено з диска'))
  }

  /** Краще відмовити одразу, ніж обірвати сорокахвилинне завантаження на повному диску. */
  const requireSpace = async (...[projectId, scope, wish]: [string, Parameters<Forecaster['download']>[1], Partial<DownloadWish>?]): Promise<void> => {
    const forecast = await forecaster.download(projectId, scope, { wish, offline: true })
    if (!forecast.enough) throw new Error(spaceMessage(forecast, forecast.fits))
  }

  const start = async (projectId: string, refs: ClipRequest[]): Promise<number> => {
    requireNoTask(projectId)
    await requireSpace(projectId, { kind: 'refs', refs }, refs[0]?.wish)
    await projects.ensureFolder(projectId)
    const count = queue.enqueue(projectId, refs)
    // «Очищено» або «Готово» більше не відповідає дійсності, щойно файли качаються знову.
    if (count && projects.get(projectId).status !== 'active') projects.update(projectId, { status: 'active' })
    return count
  }

  const showDialog = async (options: Electron.OpenDialogOptions): Promise<string | null> => {
    const window = deps.window()
    const result = await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options))
    return result.canceled ? null : (result.filePaths[0] ?? null)
  }

  return {
    getSnapshot: () => ({ task: tasks.state(), update: deps.updater.state(), settings: settings.get(), projects: projects.all(), queue: queue.state(), ai: accounts.status(), analysisRuns: analyzer.runs(), memory: memory.state(), notice: deps.takeNotice() }),

    getDiskInfo: async () => ({ freeBytes: await freeBytes(settings.get().rootDir) }),

    checkForUpdates: () => deps.updater.check(),

    async installUpdate() {
      if (queue.state().activeProjectId || tasks.state()) throw new Error(t('Дочекайтеся завершення завантажень або зупиніть їх'))
      await deps.prepareQuit()
      deps.updater.install()
    },

    checkEnvironment: () => checkEnvironment(settings.get(), deps.capabilities),

    async updateSettings(patch) {
      const next = toSettings({ ...settings.get(), ...patch }, settings.get())
      if (!isAbsolute(next.rootDir)) throw new Error(t('Вкажіть повний шлях до кореневої папки, наприклад D:\\ClipVault'))
      const problem =
        (await validateExecutable(next.ytDlpPath, 'yt-dlp')) ?? (await validateExecutable(next.ffmpegPath, 'ffmpeg'))
      if (problem) throw new Error(problem)
      settings.set(next)
      return next
    },

    pickFolder: (current) =>
      showDialog({ title: t('Оберіть папку'), defaultPath: text(current) || undefined, properties: ['openDirectory', 'createDirectory'] }),

    pickExecutable: (title) =>
      showDialog({
        title: text(title),
        properties: ['openFile'],
        filters: process.platform === 'win32' ? [{ name: t('Програми'), extensions: ['exe'] }] : []
      }),

    copyText: (value) => clipboard.writeText(text(value)),

    createProject: (input) =>
      projects.create({ name: text(input.name), note: text(input.note), folder: input.folder ? text(input.folder) : null }),

    async quickStart(url) {
      const project = await projects.quickStart(text(url))
      return { projectId: project.id, sourceId: project.sources[0]!.id }
    },

    updateProject(id, patch) {
      if (patch.status !== undefined && !statuses.includes(patch.status)) throw new Error(t('Невідомий статус'))
      projects.update(id, patch)
    },

    updateOptions: (id, patch) => projects.updateOptions(id, patch),
    duplicateProject: (id) => projects.duplicate(id),

    async deleteProject(id, deleteMode) {
      await Promise.all([queue.stop(id), tasks.cancel(id)])
      const videos = projects.videosOnlyIn([id])
      await projects.remove(id, mode(deleteMode))
      await conform.drop(videos)
    },

    rescanProject: (id) => projects.rescan(id),

    async openProjectFolder(id) {
      await projects.ensureFolder(id)
      const problem = await shell.openPath(projects.get(id).folder)
      if (problem) throw new Error(problem)
    },

    addSource: (projectId, url) => projects.addSource(projectId, text(url)),
    updateSource(projectId, sourceId, patch) {
      projects.updateSource(projectId, sourceId, patch)
      // Дані про попереднє відео вже не потрібні, тож і процес теж.
      if (patch.url !== undefined) metaRequests.get(sourceId)?.abort()
    },

    async removeSource(projectId, sourceId) {
      requireIdle(projectId)
      metaRequests.get(sourceId)?.abort()
      await projects.removeSource(projectId, sourceId)
    },

    async fetchMeta(projectId, sourceId, fresh) {
      const videoId = videoIdOf(projectId, sourceId)
      metaRequests.get(sourceId)?.abort()
      const controller = new AbortController()
      metaRequests.set(sourceId, controller)
      try {
        const { meta } = await videos.get(videoId, projects.get(projectId).options.cookies, { signal: controller.signal, newerThan: fresh ? Date.now() : 0 })
        projects.setMeta(projectId, sourceId, videoId, meta)
      } finally {
        if (metaRequests.get(sourceId) === controller) metaRequests.delete(sourceId)
      }
    },
    cancelMeta: (sourceId) => metaRequests.get(sourceId)?.abort(),

    resolveStream: (request) => streams.resolve(toStreamRequest(request)),
    checkStream: (playerId) => streams.failure(text(playerId)),
    releaseStream: (playerId) => streams.release(text(playerId)),

    preparePreview: (projectId, sourceId) =>
      previews.prepare(videoIdOf(projectId, sourceId), projects.get(projectId).options.cookies),
    cancelPreview: () => previews.cancel(),

    downloadAudio: (projectId, sourceId) => tasks.downloadAudio(projectId, sourceId),
    cancelTask: () => tasks.cancel(),
    saveFrame: (projectId, sourceId, clipId, timeMs) => tasks.saveFrame(projectId, { sourceId, clipId }, Number(timeMs) || 0),

    async mergeClips(projectId) {
      if (queue.isBusy(projectId)) throw new Error(t('Дочекайтеся, доки кліпи завантажаться'))
      await projects.rescan(projectId)
      await tasks.mergeClips(projectId)
    },

    updateMontage: (projectId, patch) => projects.updateMontage(projectId, patch),
    async pickMusic(projectId) {
      const path = await showDialog({ title: t('Оберіть музику'), properties: ['openFile'], filters: [{ name: t('Музика'), extensions: ['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'opus'] }] })
      if (path) projects.setMusic(projectId, { path, name: basename(path, extname(path)) })
      return path !== null
    },
    removeMusic: (projectId) => projects.setMusic(projectId, null),
    async previewRender(projectId) {
      await projects.rescan(projectId)
      return forecaster.render(projectId)
    },
    async renderMontage(projectId) {
      if (queue.isBusy(projectId)) throw new Error(t('Дочекайтеся, доки кліпи завантажаться'))
      await projects.rescan(projectId)
      const forecast = await forecaster.render(projectId)
      if (!forecast.enough) throw new Error(spaceMessage(forecast, null))
      await tasks.renderMontage(projectId)
    },
    async openRender(projectId, renderId) {
      const problem = await shell.openPath(await renderFile(projectId, renderId))
      if (problem) throw new Error(problem)
    },
    async revealRender(projectId, renderId) {
      shell.showItemInFolder(await renderFile(projectId, renderId))
    },
    conformStorage: () => conform.storage(),
    async clearConform() {
      if (queue.state().activeProjectId || tasks.state()) throw new Error(t('Дочекайтеся завершення завантажень або зупиніть їх'))
      await conform.clear()
    },

    async dragClips(projectId, clips) {
      const files = await Promise.all(clips.map((ref) => clipFile(projectId, ref)))
      if (!files[0]) return
      const icon = await app.getFileIcon(files[0], { size: 'normal' })
      deps.window()?.webContents.startDrag({ file: files[0], files, icon })
    },

    selectClips: (projectId, clips, selected) => projects.selectClips(projectId, clips, selected === true),

    async startDownloads(projectId, startMode) {
      await projects.rescan(projectId)
      const refs = projects
        .get(projectId)
        .sources.filter((s) => s.videoId)
        .flatMap((s) =>
          s.clips.filter((c) => !c.orphan && c.selected && (startMode === 'all' || !c.fileName)).map((c) => ({ sourceId: s.id, clipId: c.id }))
        )
      return start(projectId, refs)
    },

    async retryClip(projectId, sourceId, clipId, wish) {
      await start(projectId, [{ sourceId, clipId, wish: toWish(wish) }])
    },
    async previewDownload(projectId, scope, options) {
      await projects.rescan(projectId)
      return forecaster.download(projectId, toScope(scope), { wish: toWish(options?.wish), fresh: options?.fresh === true })
    },

    stopDownloads: (projectId) => queue.stop(text(projectId)),

    async openClip(projectId, sourceId, clipId) {
      const problem = await shell.openPath(await clipFile(projectId, { sourceId, clipId }))
      if (problem) throw new Error(problem)
    },

    async revealClip(projectId, sourceId, clipId) {
      shell.showItemInFolder(await clipFile(projectId, { sourceId, clipId }))
    },

    async deleteClip(projectId, sourceId, clipId) {
      requireNoTask(projectId)
      const status = projects.findClip(projectId, { sourceId, clipId })?.clip.status
      if (status !== 'done') throw new Error(t('Цей кліп зараз обробляється'))
      await projects.deleteClip(projectId, { sourceId, clipId })
    },

    async connectAi(input) {
      const name = provider(input?.provider)
      const key = input.key === null ? (await clipboard.readText()).trim() : text(input.key)
      // Чужий вміст буфера нікуди не надсилаємо: спершу перевіряємо, чи це взагалі ключ.
      if (input.key === null && !looksLikeKey(name, key)) throw new AiError('key', t('У буфері немає ключа. Натисніть Copy біля ключа й спробуйте ще раз'))
      const status = await accounts.connect({ provider: name, key, baseUrl: text(input.baseUrl), model: text(input.model) })
      deps.resetAiLimits()
      return status
    },
    disconnectAi: (name) => accounts.disconnect(provider(name)),
    setAiRoles: (roles) => accounts.setRoles({ main: toProvider(roles?.main), second: toProvider(roles?.second) }),
    async openKeyPage(name) {
      const found = provider(name)
      if (found !== 'custom') await shell.openExternal(KEY_PAGES[found])
    },
    clipboardHasKey: async (name) => looksLikeKey(provider(name), await clipboard.readText()),

    getAnalysis: (videoId) => analyzer.load(text(videoId)),
    startAnalysis: (projectId, sourceId, params, fresh) =>
      analyzer.start({
        videoId: videoIdOf(projectId, sourceId),
        cookies: projects.get(projectId).options.cookies,
        params: toAnalysisParams(params),
        fresh: fresh === true
      }),
    stopAnalysis: () => analyzer.stop(),
    clearAnalysis: (videoId) => analyzer.clear(text(videoId)),
    assignShots: (videoId, shotIds, target) =>
      analyzer.assign(
        text(videoId),
        toShotIds(shotIds),
        target === null ? null : 'key' in target ? { key: text(target.key) } : { label: text(target.label) }
      ),
    async findCarByPhoto(videoId) {
      const options: Electron.OpenDialogOptions = {
        title: t('Оберіть 1–3 фото машини'),
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: t('Фото'), extensions: ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'avif'] }]
      }
      const window = deps.window()
      const { canceled, filePaths } = await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options))
      return canceled || !filePaths.length ? null : analyzer.findByPhoto(text(videoId), filePaths.slice(0, 3))
    },

    markShots: (videoId, shotIds, mark) => analyzer.mark(text(videoId), toShotIds(shotIds), toMark(mark)),
    setCut: (videoId, cut) => analyzer.setCut(text(videoId), toCut(cut)),
    trimClip: (videoId, clipId, startMs, endMs) => analyzer.trimClip(text(videoId), text(clipId), Number(startMs), Number(endMs)),
    undoEdit: (videoId) => analyzer.undo(text(videoId)),
    async approveCut(projectId, sourceId) {
      requireNoTask(projectId)
      await requireSpace(projectId, { kind: 'cut', sourceId })
      const refs = await approveCut(projects, analyzer, projectId, sourceId)
      if (refs.length) return start(projectId, refs)
      if (settings.get().cleanProxy) await releaseProxies(projects.get(projectId), analyzer)
      return 0
    },
    fetchProxy: (projectId, sourceId) => analyzer.fetchProxy(videoIdOf(projectId, sourceId), projects.get(projectId).options.cookies),
    dropProxy: (videoId) => analyzer.dropProxy(text(videoId)),
    proxyStorage: () => analyzer.storage(),
    clearProxies: () => analyzer.clearProxies(),
    calibrate: (videoId) => analyzer.calibrate(text(videoId)),
    setMemoryEnabled: (enabled) => memory.setEnabled(enabled === true),
    saveRule: (rule) => memory.saveRule({ id: rule.id === null ? null : text(rule.id), text: text(rule.text), enabled: rule.enabled !== false }),
    forgetMemory: (ids) => memory.remove(Array.isArray(ids) ? ids : []),
    async exportMemory() {
      const options: Electron.SaveDialogOptions = { title: t('Зберегти пам’ять ШІ'), defaultPath: join(app.getPath('documents'), 'clipvault-ai-memory.json'), filters: [{ name: 'JSON', extensions: ['json'] }] }
      const window = deps.window()
      const { canceled, filePath } = await (window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options))
      if (canceled || !filePath) return false
      await writeFileAtomic(filePath, memory.export())
      return true
    },
    async importMemory() {
      const path = await showDialog({ title: t('Оберіть файл пам’яті ШІ'), properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] })
      if (!path) return null
      if ((await stat(path)).size > MAX_IMPORT) throw new Error(t('У цьому файлі немає пам’яті ШІ з ClipVault'))
      return memory.import(await readFile(path, 'utf8'))
    },

    previewCleanup: (ids) => projects.previewCleanup(ids),

    async cleanup(ids, deleteMode) {
      ids.forEach(requireIdle)
      await projects.cleanup(ids, mode(deleteMode))
      await conform.drop(projects.videosOnlyIn(ids))
    }
  }
}
