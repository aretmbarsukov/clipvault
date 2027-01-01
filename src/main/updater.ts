import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import electronUpdater from 'electron-updater'
import type { UpdateState } from '@shared/types'

const CHECK_EVERY_MS = 4 * 60 * 60_000

/** Сам перевіряє й завантажує нові версії. Встановлює їх після закриття або кнопкою в застосунку. */
export class Updater {
  private current: UpdateState

  constructor(private readonly onChange: (state: UpdateState) => void) {
    const supported =
      app.isPackaged && !process.env.PORTABLE_EXECUTABLE_DIR && existsSync(join(process.resourcesPath, 'app-update.yml'))
    this.current = { currentVersion: app.getVersion(), status: supported ? 'idle' : 'unsupported', newVersion: null }
  }

  state(): UpdateState {
    return this.current
  }

  private set(patch: Partial<UpdateState>): void {
    this.current = { ...this.current, ...patch }
    this.onChange(this.current)
  }

  start(): void {
    if (this.current.status === 'unsupported') return
    const { autoUpdater } = electronUpdater
    autoUpdater.autoDownload = true
    autoUpdater.autoInstallOnAppQuit = true
    autoUpdater.on('checking-for-update', () => this.set({ status: 'checking' }))
    autoUpdater.on('update-not-available', () => this.set({ status: 'idle' }))
    autoUpdater.on('update-available', ({ version }) => this.set({ status: 'downloading', newVersion: version }))
    autoUpdater.on('update-downloaded', ({ version }) => this.set({ status: 'ready', newVersion: version }))
    // Без інтернету це звичайна ситуація, тому повідомлень не показуємо.
    autoUpdater.on('error', () => this.set({ status: 'error' }))
    void this.check()
    setInterval(() => void this.check(), CHECK_EVERY_MS)
  }

  async check(): Promise<void> {
    if (!['idle', 'error'].includes(this.current.status)) return
    // Помилку вже обробила подія error.
    await electronUpdater.autoUpdater.checkForUpdates().catch(() => {})
  }

  install(): void {
    if (this.current.status === 'ready') electronUpdater.autoUpdater.quitAndInstall(true, true)
  }
}
