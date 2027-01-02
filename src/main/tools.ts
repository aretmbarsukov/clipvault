import { t } from '@shared/i18n'
import { basename, dirname, extname, join } from 'node:path'
import { stat } from 'node:fs/promises'
import type { Environment, Settings, ToolStatus } from '@shared/types'
import type { Capabilities } from './services/capabilities'
import { run, type RunResult } from './services/process'

export const ytDlpCommand = (settings: Settings): string => settings.ytDlpPath || 'yt-dlp'
export const ffmpegCommand = (settings: Settings): string => settings.ffmpegPath || 'ffmpeg'

/** ffprobe постачається разом із ffmpeg і лежить поруч. */
export const ffprobeCommand = ({ ffmpegPath }: Settings): string =>
  ffmpegPath ? join(dirname(ffmpegPath), `ffprobe${extname(ffmpegPath)}`) : 'ffprobe'

export const toolCommands = (settings: Settings): Record<'yt-dlp' | 'ffmpeg' | 'ffprobe', string> => ({
  'yt-dlp': ytDlpCommand(settings),
  ffmpeg: ffmpegCommand(settings),
  ffprobe: ffprobeCommand(settings)
})

const initialPath = process.env.PATH ?? ''

/**
 * winget змінює PATH у реєстрі, але вже запущені програми цього не бачать.
 * Перечитуємо реєстр, щоб після встановлення не доводилося перезапускати застосунок.
 */
async function refreshPath(): Promise<void> {
  if (process.platform !== 'win32') return
  const keys = ['HKCU\\Environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment']
  const values = await Promise.all(
    keys.map(async (key) => {
      try {
        const { stdout } = await run('reg', ['query', key, '/v', 'Path'], { captureStdout: true, stallMs: 5000 }).result
        return /REG_(?:EXPAND_)?SZ\s+(.*)/.exec(stdout)?.[1]?.trim() ?? ''
      } catch {
        return ''
      }
    })
  )
  const expanded = values.join(';').replace(/%([^%;]+)%/g, (whole, name: string) => process.env[name] ?? whole)
  process.env.PATH = [...new Set([...initialPath.split(';'), ...expanded.split(';')].filter(Boolean))].join(';')
}

async function check(command: string, flag: string, version: RegExp): Promise<ToolStatus> {
  try {
    // Перший запуск yt-dlp.exe повільний: антивірус перевіряє файл.
    const { code, lines, stalled } = await run(command, [flag], { stallMs: 30_000 }).result
    const found = version.exec(lines.join('\n'))?.[1] ?? null
    if (code === 0 && found) return { ok: true, version: found, detail: null }
    return { ok: false, version: null, detail: stalled ? t('Програма не відповідає') : t('Файл запускається, але це не та програма') }
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
    return { ok: false, version: null, detail: missing ? t('Не знайдено') : (error as Error).message }
  }
}

export async function checkEnvironment(settings: Settings, capabilities: Capabilities): Promise<Environment> {
  await refreshPath()
  const [ytDlp, ffmpegOnly, ffprobe, deno] = await Promise.all([
    check(ytDlpCommand(settings), '--version', /^(\d{4}\.\d{2}\.\d{2}\S*)/m),
    check(ffmpegCommand(settings), '-version', /^ffmpeg version (\S+)/m),
    check(ffprobeCommand(settings), '-version', /^ffprobe version (\S+)/m),
    check('deno', '--version', /^deno (\S+)/m)
  ])
  const ffmpeg = ffmpegOnly.ok && !ffprobe.ok ? { ok: false, version: null, detail: t('Поруч немає ffprobe') } : ffmpegOnly
  if (!ffmpeg.ok) return { ytDlp, ffmpeg, deno, encoder: null, toneMapping: false }

  capabilities.reset()
  const command = ffmpegCommand(settings)
  const runner = (args: string[]): Promise<RunResult> => run(command, args, { captureStdout: true, stallMs: 20_000 }).result
  const [encoder, toneMapping] = await Promise.all([
    capabilities.encoder(command, settings.encoder, runner),
    capabilities.toneMapping(command, runner)
  ])
  return { ytDlp, ffmpeg, deno, encoder, toneMapping }
}

/** Повертає текст проблеми або null, якщо файл підходить. */
export async function validateExecutable(path: string, expected: string): Promise<string | null> {
  if (!path) return null
  const info = await stat(path).catch(() => null)
  if (!info?.isFile()) return t('Файл не знайдено: {0}', path)
  if (process.platform === 'win32' && !/\.exe$/i.test(path)) return t('Потрібен файл .exe, а не {0}', basename(path))
  return basename(path).toLowerCase().includes(expected) ? null : t('Схоже, це не {0}: {1}', expected, basename(path))
}
