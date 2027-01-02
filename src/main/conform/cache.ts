import { createHash } from 'node:crypto'
import type { DownloadWish, StreamChoice, VideoStream } from '@shared/quality'
import { shortSide } from '@shared/quality'
import type { SyncMethod } from './align'
import type { Range } from './ranges'

/** Скачаний шматок оригіналу. Усі межі в секундах ролика. */
export interface CacheEntry extends Pick<VideoStream, 'width' | 'height' | 'fps' | 'range'> {
  key: string
  file: string
  videoId: string
  streamId: string
  audio: boolean
  /** Момент ролика, який відповідає початку файлу: від нього ffmpeg відлічує -ss. */
  originSec: number
  /** Звідки й доки у файлі є і відео, і звук. */
  startSec: number
  endSec: number
  sync: SyncMethod
  bytes: number
  usedAt: number
}

export interface ChunkRequest {
  videoId: string
  wish: DownloadWish
  choice: StreamChoice | null
  range: Range
  noAudio: boolean
  /** Кліп однаково перекодовується, тож більший кадр можна зменшити локально. */
  canConvert: boolean
}

/** Кінець файлу буває на пів кадру раніше за запит. */
const EDGE_SEC = 0.05

export const covers = (entry: Range, range: Range): boolean => entry.startSec <= range.startSec + EDGE_SEC && entry.endSec >= range.endSec - EDGE_SEC

function serves(entry: CacheEntry, { videoId, choice, wish, range, noAudio, canConvert }: ChunkRequest): boolean {
  if (entry.videoId !== videoId || !choice || !covers(entry, range) || (!noAudio && !entry.audio)) return false
  if (entry.streamId === choice.stream.id) return true
  const isSdr = entry.range === 'SDR'
  const colorOk = wish.color === 'sdr' ? isSdr || choice.tone !== 'plain' : isSdr === (choice.stream.range === 'SDR')
  return canConvert && colorOk && shortSide(entry) >= shortSide(choice.stream) && entry.fps >= choice.stream.fps - 1
}

/** Найменший шматок, якого досить: 1080p декодується в рази швидше за 2160p. */
export const findCached = (entries: CacheEntry[], request: ChunkRequest): CacheEntry | null =>
  entries.filter((entry) => serves(entry, request)).sort((a, b) => shortSide(a) - shortSide(b) || Number(a.range !== 'SDR') - Number(b.range !== 'SDR'))[0] ?? null

export function rangeKey({ videoId, wish, range, noAudio }: ChunkRequest): string {
  const parts = [videoId, wish.quality, wish.fpsCap, wish.color, noAudio, range.startSec.toFixed(1), range.endSec.toFixed(1)]
  return createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16)
}
