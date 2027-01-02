import { t } from '@shared/i18n'
import { run, type RunHandle, type RunOptions, type RunResult } from './process'

export class JobCancelled extends Error {
  constructor() {
    super(t('Скасовано'))
  }
}

/** Послідовність процесів, яку можна скасувати будь-якої миті. */
export class Job {
  private readonly abort = new AbortController()
  private process: RunHandle | null = null

  get signal(): AbortSignal {
    return this.abort.signal
  }

  async exec(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
    if (this.signal.aborted) throw new JobCancelled()
    this.process = run(command, args, { stallMs: 5 * 60_000, ...options })
    try {
      const result = await this.process.result
      if (this.signal.aborted) throw new JobCancelled()
      return result
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(t('Не знайдено {0}. Перевірте програми в налаштуваннях', command), { cause: error })
      }
      throw error
    } finally {
      this.process = null
    }
  }

  async cancel(): Promise<void> {
    this.abort.abort()
    await this.process?.kill()
  }
}
