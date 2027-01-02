import { t } from '@shared/i18n'
import { lstat, readdir, rm, rmdir } from 'node:fs/promises'
import { dirname, join, parse, resolve, sep } from 'node:path'
import type { FolderStats, Project } from '@shared/types'

export const TEMP_DIR = '.clipvault-tmp'

const isMissing = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')

/** Рахує розмір папки. Видалена вручну папка дає 0 без помилки. */
export async function measureFolder(folder: string): Promise<FolderStats> {
  const total: FolderStats = { bytes: 0, files: 0 }
  const visit = async (dir: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      // Символічні посилання ведуть за межі проєкту, тому їх пропускаємо.
      if (entry.isDirectory() && !entry.name.startsWith(TEMP_DIR)) await visit(path)
      else if (entry.isFile()) {
        const info = await lstat(path).catch(() => null)
        if (info) {
          total.bytes += info.size
          total.files++
        }
      }
    }
  }
  await visit(folder)
  return total
}

/** null: файлу немає; 'unknown': перевірити не вдалося, наприклад диск від'єднано. */
export async function fileSize(path: string): Promise<number | null | 'unknown'> {
  try {
    const info = await lstat(path)
    return info.isFile() ? info.size : null
  } catch (error) {
    if (!isMissing(error)) return 'unknown'
    const drive = await lstat(parse(resolve(path)).root).catch(() => null)
    return drive ? null : 'unknown'
  }
}

/** Повний шлях до файлу кліпу. Ім'я з JSON не може вивести за межі папки проєкту. */
export function clipPath(project: Pick<Project, 'folder'>, fileName: string): string {
  const folder = resolve(project.folder)
  const path = resolve(folder, fileName)
  if (!path.startsWith(folder.endsWith(sep) ? folder : folder + sep)) throw new Error(t('Недопустиме ім’я файлу'))
  return path
}

/** Підпапка машини зникає разом з останнім файлом. Непорожню rmdir не чіпає. */
export async function removeEmptyParent(project: Pick<Project, 'folder'>, fileName: string): Promise<void> {
  if (/[\\/]/.test(fileName)) await rmdir(dirname(clipPath(project, fileName))).catch(() => {})
}

export async function removeTemp(folder: string): Promise<void> {
  const names = await readdir(folder).catch(() => [])
  for (const name of names.filter((n) => n.startsWith(TEMP_DIR))) {
    await rm(join(folder, name), { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
  }
}

export const samePath = (a: string, b: string): boolean => {
  const key = (path: string): string => (process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path))
  return key(a) === key(b)
}
