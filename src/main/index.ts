import { setLanguage, t } from '@shared/i18n'
import { join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, Notification, safeStorage, session, shell, type MenuItemConstructorOptions } from 'electron'
import { CHANNEL_PREFIX, CHANNELS, EVENT_CHANNEL, type Result } from '@shared/ipc'
import { DEFAULT_OPTIONS, type AppEvent, type LogLine, type Settings } from '@shared/types'
import { carFolderFor } from '@shared/ai-filter'
import { DEFAULT_EXPORT } from '@shared/edl'
import { AiAccounts } from './ai/accounts'
import { Analyzer } from './ai/analyzer'
import { releaseProxies } from './ai/approve'
import { AiClient } from './ai/client'
import { MemoryStore } from './ai/memory'
import type { Http } from './ai/providers'
import { cacheDir, Conform, type Exec } from './conform/conform'
import { AppError } from './errors'
import { Forecaster, freeBytes } from './forecast'
import { clipPath, removeTemp } from './folders'
import { createHandlers } from './handlers'
import { JsonFile } from './json-file'
import { registerMediaScheme, serveMedia } from './media-protocol'
import { Previews } from './previews'
import { Projects } from './projects'
import { DownloadQueue } from './queue'
import { toProjects, toSettings } from './sanitize'
import { StreamProxy } from './stream-proxy'
import { Streams } from './streams'
import { Tasks } from './tasks'
import { Updater } from './updater'
import { Videos } from './videos'
import { Capabilities } from './services/capabilities'
import { Job } from './services/job'
import { toolCommands } from './tools'

let window: BrowserWindow | null = null
let shutdown: (() => Promise<void>) | null = null
let closing = false
let releaseStreams = (): void => {}

const devUrl = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL

const emit = (event: AppEvent): void => {
  if (window && !window.isDestroyed()) window.webContents.send(EVENT_CHANNEL, event)
}

/** ffmpeg пише десятки рядків на секунду, тому надсилаємо лог пачками. */
const logBuffer: LogLine[] = []
let logTimer: NodeJS.Timeout | null = null
const log = (line: LogLine): void => {
  if (line.transient && logBuffer.at(-1)?.transient) logBuffer.pop()
  logBuffer.push(line)
  logTimer ??= setTimeout(() => {
    logTimer = null
    emit({ type: 'log', lines: logBuffer.splice(0) })
  }, 120)
}

function createWindow(): void {
  window = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 1040,
    minHeight: 600,
    show: false,
    title: 'ClipVault',
    backgroundColor: '#09090b',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#09090b', symbolColor: '#a1a1aa', height: 36 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  })
  const { webContents } = window
  window.once('ready-to-show', () => window?.show())
  window.on('closed', () => (window = null))

  webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url)
    return { action: 'deny' }
  })
  // Після перезавантаження сторінки старі потоки вже нікому не потрібні.
  webContents.on('did-start-navigation', (details) => details.isMainFrame && !details.isSameDocument && releaseStreams())
  webContents.on('render-process-gone', () => releaseStreams())
  webContents.on('will-navigate', (event) => event.preventDefault())
  webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))

  // Electron не має власного контекстного меню, а посилання часто вставляють мишею.
  webContents.on('context-menu', (_event, { isEditable, selectionText, editFlags }) => {
    const items: MenuItemConstructorOptions[] = isEditable
      ? [
          { label: t('Вирізати'), role: 'cut', enabled: editFlags.canCut },
          { label: t('Копіювати'), role: 'copy', enabled: editFlags.canCopy },
          { label: t('Вставити'), role: 'paste', enabled: editFlags.canPaste },
          { type: 'separator' },
          { label: t('Виділити все'), role: 'selectAll' }
        ]
      : selectionText
        ? [{ label: t('Копіювати'), role: 'copy' }]
        : []
    if (items.length) Menu.buildFromTemplate(items).popup()
  })

  if (devUrl) void window.loadURL(devUrl)
  else void window.loadFile(join(__dirname, '../renderer/index.html'))
}

/** Кадр 320 px для пам'яті правок: досить, щоб упізнати кузов, і замало, щоб роздути файл. */
async function thumb(path: string): Promise<string | null> {
  const image = nativeImage.createFromPath(path)
  if (image.isEmpty()) return null
  return image.resize(image.getAspectRatio() < 1 ? { height: 320 } : { width: 320 }).toJPEG(72).toString('base64')
}

async function start(): Promise<void> {
  const dataDir = app.getPath('userData')
  const reportSaveError = (error: Error): void =>
    emit({ type: 'toast', kind: 'error', message: t('Не вдалося зберегти дані: {0}', error.message) })
  const settingsFile = new JsonFile<unknown>(join(dataDir, 'settings.json'), reportSaveError)
  const projectsFile = new JsonFile<unknown>(join(dataDir, 'projects.json'), reportSaveError)
  const [savedSettings, savedProjects] = await Promise.all([settingsFile.load(), projectsFile.load()])

  let settings: Settings = toSettings(savedSettings.data, {
    language: app.getLocale().startsWith('ru') ? 'ru' : 'uk',
    rootDir: join(app.getPath('videos'), 'ClipVault'),
    ytDlpPath: '',
    ffmpegPath: '',
    encoder: 'auto',
    markMode: 'player',
    previewQuality: '720',
    cleanProxy: true,
    proxyQuality: '720',
    defaults: DEFAULT_OPTIONS,
    exportDefaults: DEFAULT_EXPORT
  })
  setLanguage(settings.language)
  let notice =
    savedSettings.recovered || savedProjects.recovered
      ? t('Файл даних було пошкоджено. Відновлено копію з попереднього запуску')
      : null

  const projects = new Projects(toProjects(savedProjects.data), {
    file: projectsFile,
    emit,
    settings: () => settings,
    trash: (path) => shell.trashItem(path)
  })
  const capabilities = new Capabilities()

  // net.fetch, а не fetch: так діють системний проксі й сертифікати Windows.
  const http: Http = (url, init) => net.fetch(url, { ...init, credentials: 'omit' })
  const accounts = new AiAccounts({ path: join(dataDir, 'ai.json'), vault: safeStorage, http, onError: reportSaveError })
  await accounts.load()
  const memory = new MemoryStore({ path: join(dataDir, 'ai_feedback.json'), emit: (next) => emit({ type: 'memory', memory: next }), onError: reportSaveError })
  if ((await memory.load()).recovered) notice ??= t('Файл пам’яті ШІ було пошкоджено. Його копія лежить поруч, відновлено попередній стан')
  const client = new AiClient({ http, log: (text) => log({ text: `[${t('ШІ')}] ${text}`, transient: false }), onWait: (until) => analyzer.waiting(until) })
  const analyzer: Analyzer = new Analyzer({ dir: join(dataDir, 'ai'), settings: () => settings, client, credentials: (role) => accounts.credentials(role), memory, thumb, emit, log })
  void analyzer.prune()

  const videos = new Videos({ settings: () => settings, log })
  const conform = new Conform({
    dir: () => cacheDir(settings.rootDir),
    settings: () => settings,
    log,
    async refresh(videoId, cookies, signal) {
      const meta = await videos.get(videoId, cookies, { signal, newerThan: Date.now() }).then((video) => video.meta, () => null)
      if (meta) for (const project of projects.all()) for (const source of project.sources) if (source.videoId === videoId) projects.setMeta(project.id, source.id, videoId, meta)
      return meta
    },
    proxy: (videoId) => analyzer.proxyFile(videoId)
  })
  void conform.prune().catch(() => {})
  const exec: Exec = (tool, args, options) => new Job().exec(toolCommands(settings)[tool], args, options)
  const forecaster = new Forecaster({
    projects,
    conform,
    freeBytes,
    exec,
    // Без ffmpeg скачування однаково не почнеться, а його відсутність пояснюють налаштування.
    toneMapping: () => capabilities.toneMapping(toolCommands(settings).ffmpeg, (args) => exec('ffmpeg', args, { captureStdout: true, stallMs: 20_000 })).catch(() => true),
    fetchMeta: async (videoId, cookies, fresh) => (await videos.get(videoId, cookies, { signal: new AbortController().signal, newerThan: fresh ? Date.now() : 0 })).meta,
    analysis: async (videoId) => {
      await analyzer.flush()
      return analyzer.load(videoId)
    }
  })

  const queue = new DownloadQueue({
    projects,
    capabilities,
    conform,
    settings: () => settings,
    emit,
    log,
    async carFolder(videoId, clip) {
      const analysis = await analyzer.load(videoId)
      return analysis && carFolderFor(analysis, clip.startMs, clip.endMs)
    },
    onProjectFinished(projectId, done, failed) {
      const name = projects.all().find((p) => p.id === projectId)?.name ?? ''
      const message = failed ? t('{0}: готово {1}, з помилкою {2}', name, done, failed) : t('{0}: усі кліпи завантажено ({1})', name, done)
      emit({ type: 'toast', kind: failed ? 'error' : 'success', message })
      const project = projects.all().find((p) => p.id === projectId)
      if (project && settings.cleanProxy) void releaseProxies(project, analyzer).catch(() => {})
      if (window && !window.isFocused() && Notification.isSupported()) new Notification({ title: 'ClipVault', body: message }).show()
    }
  })
  const tasks = new Tasks({ projects, capabilities, conform, settings: () => settings, emit, log })
  const previews = new Previews({ dir: join(dataDir, 'previews'), settings: () => settings, emit, log })
  void previews.prune()
  const proxy = new StreamProxy({
    log: (text) => log({ text: `[${t('плеєр')}] ${text}`, transient: false }),
    async systemProxy(url) {
      const rule = (await session.defaultSession.resolveProxy(url)).split(';')[0]?.trim() ?? ''
      const [, kind, host] = /^(PROXY|HTTPS) (\S+)$/.exec(rule) ?? []
      return host ? `${kind === 'HTTPS' ? 'https' : 'http'}://${host}` : null
    }
  })
  const streams = new Streams({ projects, videos, proxy, log })
  releaseStreams = () => streams.releaseAll()
  serveMedia(([kind, ...ids]) => {
    if (kind === 'keyframe') return analyzer.keyframePath(ids[0] ?? '', Number(ids[1]), Number(ids[2]))
    if (kind === 'proxy') return analyzer.proxyPath(ids[0] ?? '')
    if (kind === 'preview') return previews.path(ids[0] ?? '')
    const found = projects.findClip(ids[0] ?? '', { sourceId: ids[1] ?? '', clipId: ids[2] ?? '' })
    return found?.clip.fileName ? clipPath(found.project, found.clip.fileName) : null
  })
  shutdown = async () => {
    await Promise.all([queue.stop(), tasks.cancel(), previews.cancel(), videos.cancelAll(), streams.close(), analyzer.stop()])
    await Promise.all([accounts.flush(), analyzer.flush(), memory.flush(), settingsFile.flush(), projectsFile.flush()])
  }

  const updater = new Updater((update) => emit({ type: 'update', update }))
  const handlers = createHandlers({
    updater,
    tasks,
    conform,
    forecaster,
    previews,
    videos,
    streams,
    accounts,
    analyzer,
    memory,
    resetAiLimits: () => client.reset(),
    async prepareQuit() {
      // Інсталятор уже чекатиме на вихід, тому зберегти все треба до його запуску.
      await shutdown?.()
    },
    projects,
    queue,
    capabilities,
    log,
    window: () => window,
    settings: {
      get: () => settings,
      set(next) {
        settings = next
        setLanguage(next.language)
        settingsFile.schedule(() => settings)
      }
    },
    takeNotice() {
      const value = notice
      notice = null
      return value
    }
  })
  for (const channel of CHANNELS) {
    const handler = handlers[channel] as (...args: unknown[]) => unknown
    ipcMain.handle(CHANNEL_PREFIX + channel, async (event, ...args: unknown[]): Promise<Result<unknown>> => {
      try {
        if (event.sender !== window?.webContents || event.senderFrame?.parent !== null) {
          throw new Error(t('Запит відхилено'))
        }
        return { ok: true, data: await handler(...args) }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error), code: error instanceof AppError ? error.code : undefined }
      }
    })
  }

  // Після аварійного завершення могли лишитися незавершені файли.
  for (const project of projects.all()) void removeTemp(project.folder).catch(() => {})
  createWindow()
  updater.start()
}

if (!app.requestSingleInstanceLock()) app.quit()
else {
  registerMediaScheme()
  app.setAppUserModelId('app.clipvault.desktop')
  Menu.setApplicationMenu(null)

  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore()
    window?.focus()
  })
  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', (event) => {
    if (!shutdown) return
    // Чекаємо, доки yt-dlp та ffmpeg справді завершаться й дані збережуться.
    event.preventDefault()
    if (closing) return
    closing = true
    void shutdown().finally(() => {
      shutdown = null
      app.quit()
    })
  })

  void app
    .whenReady()
    .then(start)
    .catch((error: Error) => {
      dialog.showErrorBox(t('ClipVault не вдалося запустити'), error.message)
      app.exit(1)
    })
}
