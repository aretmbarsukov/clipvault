import { setTimeout as delay } from 'node:timers/promises'
import { t } from '@shared/i18n'
import { AiError, askModel, LAST_LEVEL, type Credentials, type Http, type VisionRequest } from './providers'

export type { VisionRequest } from './providers'

interface Deps {
  http: Http
  log: (text: string) => void
  /** Коли скінчиться вимушена пауза; null, коли робота триває. */
  onWait: (until: number | null) => void
  now?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<unknown>
}

const RETRIES: Partial<Record<AiError['kind'], number>> = { minute: 6, busy: 4, network: 3 }
const MAX_PAUSE_MS = 90_000

/** Добові ліміти Google скидаються опівночі за часом Каліфорнії. */
export function nextPacificMidnight(now: number): number {
  const clock = new Date(now).toLocaleTimeString('en-GB', { timeZone: 'America/Los_Angeles' })
  const [hours = 0, minutes = 0, seconds = 0] = clock.split(':').map(Number)
  return Math.floor(now / 1000) * 1000 - (((hours % 24) * 60 + minutes) * 60 + seconds) * 1000 + 24 * 3600_000
}

/** Один запит за раз. Чекає на хвилинні ліміти, а вичерпані моделі замінює наступними. */
export class AiClient {
  /** Моделі, до яких поки немає сенсу звертатися. */
  private readonly blocked = new Map<string, { until: number; error: AiError }>()
  private readonly levels = new Map<string, number>()
  private readonly pace = new Map<string, number>()
  private readonly lastCall = new Map<string, number>()
  private readonly now: () => number
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<unknown>

  constructor(private readonly deps: Deps) {
    this.now = deps.now ?? Date.now
    this.sleep = deps.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }))
  }

  /** Новий ключ має власні ліміти. */
  reset(): void {
    this.blocked.clear()
    this.pace.clear()
  }

  private async pause(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0) return
    // Коротких пауз користувачу не показуємо.
    if (ms > 3000) this.deps.onWait(this.now() + ms)
    try {
      await this.sleep(ms, signal)
    } finally {
      if (ms > 3000) this.deps.onWait(null)
    }
  }

  async ask(credentials: Credentials, request: VisionRequest, signal: AbortSignal): Promise<{ text: string; model: string }> {
    let last: AiError | null = null
    for (const model of credentials.models) {
      const id = `${credentials.provider}/${model}`
      const block = this.blocked.get(id)
      if (block && block.until > this.now()) {
        last = block.error.kind === 'quota' || !last ? block.error : last
        continue
      }
      const tries: Partial<Record<AiError['kind'], number>> = {}
      for (;;) {
        signal.throwIfAborted()
        await this.pause((this.lastCall.get(id) ?? 0) + (this.pace.get(id) ?? 0) - this.now(), signal)
        this.lastCall.set(id, this.now())
        try {
          const text = await askModel(this.deps.http, credentials, model, request, this.levels.get(id) ?? 0, signal)
          return { text, model }
        } catch (error) {
          signal.throwIfAborted()
          if (!(error instanceof AiError)) throw error
          this.deps.log(`${model}: ${error.message}`)
          last = error
          if (error.kind === 'key' || error.kind === 'region') throw error
          if (error.kind === 'format') {
            const level = this.levels.get(id) ?? 0
            if (level === LAST_LEVEL) break
            this.levels.set(id, level + 1)
            continue
          }
          if (error.kind === 'quota' || error.kind === 'model') {
            const until = nextPacificMidnight(this.now())
            last = new AiError(error.kind, error.message, { retryAt: until })
            this.blocked.set(id, { until, error: last })
            break
          }
          const count = (tries[error.kind] = (tries[error.kind] ?? 0) + 1)
          if (count > (RETRIES[error.kind] ?? 0)) break
          if (error.limits.perMinute) this.pace.set(id, 60_000 / error.limits.perMinute)
          const backoff = 1000 * 2 ** count * (error.kind === 'minute' ? 4 : 1)
          await this.pause(Math.min(MAX_PAUSE_MS, Math.max(backoff, error.limits.waitMs ?? 0)), signal)
        }
      }
      // Без мережі інша модель не допоможе.
      if (last?.kind === 'network') throw last
      this.deps.log(t('{0} зараз не відповідає, пробуємо наступну модель', model))
    }
    const quota = [...this.blocked.entries()].find(([id, b]) => b.error.kind === 'quota' && b.until > this.now() && credentials.models.some((m) => id === `${credentials.provider}/${m}`))
    throw quota?.[1].error ?? last ?? new AiError('model', t('Сервіс не має жодної моделі, яка бачить зображення'))
  }
}
