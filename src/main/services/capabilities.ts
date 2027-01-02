import type { EncoderChoice, EncoderId } from '@shared/types'
import { buildEncoderTestArgs } from './ffmpeg'
import type { RunResult } from './process'

/** Запускає ffmpeg із цими аргументами. Виняток означає, що перевірку перервано. */
export type FfmpegRunner = (args: string[]) => Promise<RunResult>

const GPU_ORDER: EncoderId[] = ['nvenc', 'amf', 'qsv']

/** Пам'ятає, що справді вміє ffmpeg на цьому комп'ютері. */
export class Capabilities {
  private encoders = new Map<string, boolean>()
  private filters = new Map<string, boolean>()

  reset(): void {
    this.encoders.clear()
    this.filters.clear()
  }

  private async works(command: string, encoder: EncoderId, run: FfmpegRunner): Promise<boolean> {
    const key = `${command}|${encoder}`
    const known = this.encoders.get(key)
    if (known !== undefined) return known
    const ok = (await run(buildEncoderTestArgs(encoder))).code === 0
    this.encoders.set(key, ok)
    return ok
  }

  async encoder(command: string, choice: EncoderChoice, run: FfmpegRunner): Promise<EncoderId> {
    const candidates = choice === 'auto' ? GPU_ORDER : choice === 'cpu' ? [] : [choice]
    for (const encoder of candidates) if (await this.works(command, encoder, run)) return encoder
    return 'cpu'
  }

  /** -fps_mode з'явився у ffmpeg 5.1, а -vsync звідти вже прибирають. */
  async cfrFlag(command: string, run: FfmpegRunner): Promise<boolean> {
    const key = `${command}|fps_mode`
    const known = this.filters.get(key)
    if (known !== undefined) return known
    const ok = (await run(['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:d=0.1', '-fps_mode', 'cfr', '-f', 'null', '-'])).code === 0
    this.filters.set(key, ok)
    return ok
  }

  async toneMapping(command: string, run: FfmpegRunner): Promise<boolean> {
    const known = this.filters.get(command)
    if (known !== undefined) return known
    const { stdout } = await run(['-hide_banner', '-filters'])
    const ok = /\bzscale\b/.test(stdout) && /\btonemap\b/.test(stdout)
    this.filters.set(command, ok)
    return ok
  }
}
