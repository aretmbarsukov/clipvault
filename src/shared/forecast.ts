import type { ExportPlan } from './edl'
import type { DownloadWish, Quality } from './quality'

/** Які кліпи рахувати: залишені в чорновій нарізці, ще не скачані, усі позначені або один. */
export type DownloadScope = { kind: 'cut'; sourceId: string } | { kind: 'missing' } | { kind: 'all' } | { kind: 'clip'; sourceId: string; clipId: string }

export interface SpaceForecast {
  /** Скільки доведеться скачати з YouTube. */
  downloadBytes: number
  /** Разом із тимчасовими файлами та запасом. */
  neededBytes: number
  /** null: система не сказала, тоді не блокуємо. */
  freeBytes: number | null
  enough: boolean
  /** Стільки звільнить очистка кешу вихідників. */
  cacheBytes: number
}

export interface SourceForecast {
  sourceId: string
  title: string
  clips: number
  /** Скільки з них уже є у кеші та скільки візьмемо з легкої копії. */
  cached: number
  proxied: number
  /** «2160p60 HDR» від найвищої якості. */
  available: string[]
  choice: string | null
  warnings: string[]
  bytes: number
  /** Чому якості невідомі або нічого не підходить. */
  error: string | null
}

export interface DownloadForecast extends SpaceForecast {
  clips: number
  sources: SourceForecast[]
  /** Найвища якість, якій вистачить місця, коли обраній не вистачає. */
  fits: Quality | null
}

export interface ForecastOptions {
  /** Інша якість лише для цього прогнозу. */
  wish?: Partial<DownloadWish>
  /** Запитати YouTube знову. */
  fresh?: boolean
}

export interface RenderForecast extends SpaceForecast {
  plan: ExportPlan
  durationSec: number
  slots: { id: string; label: string | null; local: boolean }[]
  /** Стільки кліпів доведеться докачати перед рендером. */
  missing: number
  outputBytes: number
  warnings: string[]
}
