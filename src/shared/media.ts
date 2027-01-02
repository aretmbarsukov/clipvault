import { t } from './i18n'
import { tierOf } from './quality'
import type { MediaInfo, VideoMeta } from './types'

const CODECS: Record<string, string> = { h264: 'H.264', hevc: 'HEVC', vp9: 'VP9', av1: 'AV1' }

export const codecLabel = (media: MediaInfo): string => `${CODECS[media.codec] ?? media.codec.toUpperCase()} ${media.bitDepth}-bit`

export function resolutionLabel(media: MediaInfo): string {
  const lines = tierOf(media)
  return lines >= 2160 ? '4K' : lines >= 1440 ? '2K' : `${lines}p`
}

/** Чому файл можуть не відкрити Медіапрогравач Windows, CapCut, DaVinci або TikTok. Порожньо: усе гаразд. */
export function compatibilityIssues(media: MediaInfo): string[] {
  return [
    media.codec === 'h264' ? null : t('кодек {0} замість H.264', CODECS[media.codec] ?? media.codec),
    media.bitDepth > 8 ? t('{0} біт замість 8', media.bitDepth) : null,
    media.hdr ? t('HDR ({0}) замість SDR', media.hdr) : null,
    media.audioCodec === null || media.audioCodec === 'aac' ? null : t('звук {0} замість AAC', media.audioCodec)
  ].filter((issue) => issue !== null)
}

/** «до 2160p, 60 fps» або перелік, якщо fps у якостей різний. */
export function qualitySummary({ streams }: Pick<VideoMeta, 'streams'>): string | null {
  const tiers = [...new Set(streams.map(tierOf))].sort((a, b) => b - a)
  const main = tiers.filter((tier) => tier >= 720).map((tier) => ({ tier, fps: Math.max(...streams.filter((s) => tierOf(s) === tier).map((s) => s.fps)) }))
  if (!tiers.length) return null
  const top = t('до {0}p', tiers[0]!)
  if (!main.length || !main[0]!.fps) return top
  if (main.every(({ fps }) => fps === main[0]!.fps)) return `${top}, ${main[0]!.fps} fps`
  return main.map(({ tier, fps }) => `${tier}p ${fps} fps`).join(', ')
}
