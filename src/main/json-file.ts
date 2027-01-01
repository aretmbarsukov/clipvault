import { copyFile, mkdir, open, readFile, rename } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

/** Антивірус або індексатор Windows може на мить заблокувати файл під час rename. */
export async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(from, to)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      if (attempt >= 8 || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw error
      await sleep(25 * (attempt + 1))
    }
  }
}

export async function writeFileAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.tmp`
  const handle = await open(temp, 'w')
  try {
    await handle.writeFile(content, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await renameWithRetry(temp, path)
}

/** JSON-файл із відкладеним атомарним записом і резервною копією останнього вдалого запуску. */
export class JsonFile<T> {
  private timer: NodeJS.Timeout | null = null
  private writing: Promise<void> = Promise.resolve()
  private getValue: (() => T) | null = null

  constructor(
    private readonly path: string,
    private readonly onError: (error: Error) => void,
    private readonly delayMs = 250
  ) {}

  async load(): Promise<{ data: unknown; recovered: boolean }> {
    const backup = `${this.path}.bak`
    const main = await this.tryRead(this.path)
    if (main.state === 'ok') {
      await copyFile(this.path, backup).catch(() => {})
      return { data: main.data, recovered: false }
    }
    // Пошкоджений файл не затираємо: його ще можна врятувати вручну.
    if (main.state === 'corrupt') await renameWithRetry(this.path, `${this.path}.corrupt-${Date.now()}`)
    const saved = await this.tryRead(backup)
    return { data: saved.state === 'ok' ? saved.data : null, recovered: main.state === 'corrupt' }
  }

  private async tryRead(path: string): Promise<{ state: 'ok'; data: unknown } | { state: 'missing' | 'corrupt' }> {
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' }
      throw error
    }
    try {
      return { state: 'ok', data: JSON.parse(text) }
    } catch {
      return { state: 'corrupt' }
    }
  }

  schedule(getValue: () => T): void {
    this.getValue = getValue
    this.timer ??= setTimeout(() => void this.flush(), this.delayMs)
  }

  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.writing = this.writing.then(async () => {
      const getValue = this.getValue
      if (!getValue) return
      this.getValue = null
      try {
        await writeFileAtomic(this.path, JSON.stringify(getValue(), null, 2))
      } catch (error) {
        this.getValue ??= getValue
        this.onError(error as Error)
      }
    })
    return this.writing
  }

}
