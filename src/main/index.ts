import { join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, shell, type MenuItemConstructorOptions } from 'electron'
import { CHANNEL_PREFIX, CHANNELS, EVENT_CHANNEL, type Result } from '@shared/ipc'
import { DEFAULT_OPTIONS, type AppEvent, type LogLine, type Settings } from '@shared/types'
import { clipPath, removeTemp } from './folders'
import { createHandlers } from './handlers'
import { JsonFile } from './json-file'
import { registerMediaScheme, serveMedia } from './media-protocol'
import { Previews } from './previews'
import { Projects } from './projects'
import { DownloadQueue } from './queue'
import { toProjects, toSettings } from './sanitize'
import { Tasks } from './tasks'
import { Updater } from './updater'
import { Capabilities } from './services/capabilities'

let window: BrowserWindow | null = null
let shutdown: (() => Promise<void>) | null = null
let closing = false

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
  webContents.on('will-navigate', (event) => event.preventDefault())
  webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))

  // Electron не має власного контекстного меню, а посилання часто вставляють мишею.
  webContents.on('context-menu', (_event, { isEditable, selectionText, editFlags }) => {
    const items: MenuItemConstructorOptions[] = isEditable
      ? [
          { label: 'Вирізати', role: 'cut', enabled: editFlags.canCut },
          { label: 'Копіювати', role: 'copy', enabled: editFlags.canCopy },
          { label: 'Вставити', role: 'paste', enabled: editFlags.canPaste },
          { type: 'separator' },
          { label: 'Виділити все', role: 'selectAll' }
        ]
      : selectionText
        ? [{ label: 'Копіювати', role: 'copy' }]
        : []
    if (items.length) Menu.buildFromTemplate(items).popup()
  })

  if (devUrl) void window.loadURL(devUrl)
  else void window.loadFile(join(__dirname, '../renderer/index.html'))
}

async function start(): Promise<void> {
  const dataDir = app.getPath('userData')
  const reportSaveError = (error: Error): void =>
    emit({ type: 'toast', kind: 'error', message: `Не вдалося зберегти дані: ${error.message}` })
  const settingsFile = new JsonFile<unknown>(join(dataDir, 'settings.json'), reportSaveError)
  const projectsFile = new JsonFile<unknown>(join(dataDir, 'projects.json'), reportSaveError)
  const [savedSettings, savedProjects] = await Promise.all([settingsFile.load(), projectsFile.load()])

  let settings: Settings = toSettings(savedSettings.data, {
    rootDir: join(app.getPath('videos'), 'ClipVault'),
    ytDlpPath: '',
    ffmpegPath: '',
    encoder: 'auto',
    defaults: DEFAULT_OPTIONS
  })
  let notice =
    savedSettings.recovered || savedProjects.recovered
      ? 'Файл даних було пошкоджено. Відновлено копію з попереднього запуску'
      : null

  const projects = new Projects(toProjects(savedProjects.data), {
    file: projectsFile,
    emit,
    settings: () => settings,
    trash: (path) => shell.trashItem(path)
  })
  const capabilities = new Capabilities()
  const queue = new DownloadQueue({
    projects,
    capabilities,
    settings: () => settings,
    emit,
    log,
    onProjectFinished(projectId, done, failed) {
      const name = projects.all().find((p) => p.id === projectId)?.name ?? ''
      const message = failed ? `${name}: готово ${done}, з помилкою ${failed}` : `${name}: усі кліпи завантажено (${done})`
      emit({ type: 'toast', kind: failed ? 'error' : 'success', message })
      if (window && !window.isFocused() && Notification.isSupported()) new Notification({ title: 'ClipVault', body: message }).show()
    }
  })
  const tasks = new Tasks({ projects, capabilities, settings: () => settings, emit, log })
  const previews = new Previews({ dir: join(dataDir, 'previews'), settings: () => settings, emit, log })
  void previews.prune()
  serveMedia(([kind, ...ids]) => {
    if (kind === 'preview') return previews.path(ids[0] ?? '')
    const found = projects.findClip(ids[0] ?? '', { sourceId: ids[1] ?? '', clipId: ids[2] ?? '' })
    return found?.clip.fileName ? clipPath(found.project, found.clip.fileName) : null
  })
  shutdown = async () => {
    await Promise.all([queue.stop(), tasks.cancel(), previews.cancel()])
    await Promise.all([settingsFile.flush(), projectsFile.flush()])
  }

  const updater = new Updater((update) => emit({ type: 'update', update }))
  const handlers = createHandlers({
    updater,
    tasks,
    previews,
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
          throw new Error('Запит відхилено')
        }
        return { ok: true, data: await handler(...args) }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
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
      dialog.showErrorBox('ClipVault не вдалося запустити', error.message)
      app.exit(1)
    })
}
