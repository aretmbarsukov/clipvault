import type { MediaInfo } from './types'

const CODECS: Record<string, string> = { h264: 'H.264', hevc: 'HEVC', vp9: 'VP9', av1: 'AV1' }

export const codecLabel = (media: MediaInfo): string => `${CODECS[media.codec] ?? media.codec.toUpperCase()} ${media.bitDepth}-bit`

/** Кінематографічні 3840×1600 теж 4K, тому враховуємо обидві сторони кадру. */
export function resolutionLabel({ width, height }: MediaInfo): string {
  const long = Math.max(width, height)
  const lines = Math.max(Math.min(width, height), Math.round((long * 9) / 16))
  return lines >= 2160 ? '4K' : lines >= 1440 ? '2K' : `${lines}p`
}

/** Чому файл можуть не відкрити Медіапрогравач Windows, CapCut, DaVinci або TikTok. Порожньо: усе гаразд. */
export function compatibilityIssues(media: MediaInfo): string[] {
  return [
    media.codec === 'h264' ? null : `кодек ${CODECS[media.codec] ?? media.codec} замість H.264`,
    media.bitDepth > 8 ? `${media.bitDepth} біт замість 8` : null,
    media.hdr ? `HDR (${media.hdr}) замість SDR` : null,
    media.audioCodec === null || media.audioCodec === 'aac' ? null : `звук ${media.audioCodec} замість AAC`
  ].filter((issue) => issue !== null)
}
