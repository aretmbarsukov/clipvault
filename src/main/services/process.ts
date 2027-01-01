import { spawn, type ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

const isWindows = process.platform === 'win32'

export interface RunOptions {
  cwd?: string
  /** Рядки stdout і stderr разом, у порядку надходження. */
  onLine?: (line: string) => void
  /** Якщо процес мовчить довше, він вважається завислим і завершується. */
  stallMs?: number
  /** Повернути stdout цілком (для JSON). */
  captureStdout?: boolean
}

export interface RunResult {
  code: number | null
  stdout: string
  lines: string[]
  stalled: boolean
}

export interface RunHandle {
  result: Promise<RunResult>
  /** Завершує процес разом з усіма нащадками й чекає, доки вони зникнуть. */
  kill(): Promise<void>
}

const KEEP_LINES = 80

/** Запускає програму масивом аргументів, ніколи через оболонку. */
export function run(command: string, args: string[], options: RunOptions = {}): RunHandle {
  const child = spawn(command, args, {
    cwd: options.cwd,
    shell: false,
    windowsHide: true,
    // Поза Windows дерево завершується через групу процесів.
    detached: !isWindows,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' }
  })

  const lines: string[] = []
  let stdout = ''
  let stalled = false
  let stallTimer: NodeJS.Timeout | null = null

  const touch = (): void => {
    if (!options.stallMs) return
    if (stallTimer) clearTimeout(stallTimer)
    stallTimer = setTimeout(() => {
      stalled = true
      void killTree(child)
    }, options.stallMs)
  }

  const onLine = (line: string): void => {
    lines.push(line)
    if (lines.length > KEEP_LINES) lines.shift()
    options.onLine?.(line)
  }

  const flushers = [child.stdout, child.stderr].map((stream) => {
    const captured = options.captureStdout && stream === child.stdout
    const splitter = createLineSplitter(onLine)
    const decoder = new StringDecoder('utf8')
    stream.on('data', (chunk: Buffer) => {
      touch()
      const text = decoder.write(chunk)
      if (captured) stdout += text
      else splitter.push(text)
    })
    return () => splitter.end()
  })
  touch()

  const result = new Promise<RunResult>((resolve, reject) => {
    child.once('error', (error) => {
      if (stallTimer) clearTimeout(stallTimer)
      reject(error)
    })
    child.once('close', (code) => {
      if (stallTimer) clearTimeout(stallTimer)
      flushers.forEach((flush) => flush())
      resolve({ code, stdout, lines, stalled })
    })
  })
  // Той, хто викликав, однаково отримає помилку; це лише глушить попередження до await.
  result.catch(() => {})

  return { result, kill: () => killTree(child) }
}

/** ffmpeg розділяє рядки прогресу символом \r, решта програм пише \n. */
export function createLineSplitter(onLine: (line: string) => void): { push(text: string): void; end(): void } {
  let rest = ''
  const emit = (line: string): void => {
    if (line.trim()) onLine(line.trimEnd())
  }
  return {
    push(text) {
      const parts = (rest + text).split(/[\r\n]+/)
      rest = parts.pop() ?? ''
      parts.forEach(emit)
    },
    end() {
      emit(rest)
      rest = ''
    }
  }
}

function killTree(child: ChildProcess): Promise<void> {
  const { pid } = child
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    const giveUp = setTimeout(resolve, 5000)
    child.once('close', () => {
      clearTimeout(giveUp)
      resolve()
    })
    if (isWindows) {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      killer.once('error', () => child.kill())
    } else {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }
  })
}
