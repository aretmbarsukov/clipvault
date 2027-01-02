import { tierOf, type VideoStream } from '@shared/quality'

/** Шматки, проміжні файли й готове відео якийсь час лежать на диску разом. */
export const SPACE_FACTOR = 2.3

/** Типовий бітрейт YouTube, Мбіт/с за 30 fps: для випадків, коли розмір потоку не вказано. */
const TYPICAL_MBPS: [tier: number, mbps: number][] = [
  [2160, 16],
  [1440, 8],
  [1080, 3],
  [720, 1.8],
  [0, 1]
]
const AUDIO_MBPS = 0.16

export function estimateBytes({ stream, audioBytes, durationSec, seconds }: { stream: VideoStream; audioBytes: number | null; durationSec: number | null; seconds: number }): number {
  const typical = TYPICAL_MBPS.find(([tier]) => tierOf(stream) >= tier)![1] * (stream.fps > 31 ? 1.6 : 1)
  const perSecond = (bytes: number | null, mbps: number): number => (bytes && durationSec ? bytes / durationSec : (mbps * 1_000_000) / 8)
  return Math.round((perSecond(stream.bytes, typical) + perSecond(audioBytes, AUDIO_MBPS)) * seconds)
}

export interface SpaceCheck {
  enough: boolean
  neededBytes: number
  freeBytes: number | null
}

/** null: система не сказала, скільки місця лишилося, тоді роботу не блокуємо. */
export function checkSpace(downloadBytes: number, freeBytes: number | null): SpaceCheck {
  const neededBytes = Math.round(downloadBytes * SPACE_FACTOR)
  return { enough: freeBytes === null || freeBytes >= neededBytes, neededBytes, freeBytes }
}
