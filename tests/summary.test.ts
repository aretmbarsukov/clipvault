import { describe, expect, it } from 'vitest'
import { formatSeconds } from '@shared/format'
import type { Clip, ClipOrigin, RenderResult, SourceSummary } from '@shared/types'
import { clipsSummary, renderSources, renderSummary } from '../src/renderer/src/lib/summary'

const origin = (patch: Partial<ClipOrigin> = {}): ClipOrigin => ({ tier: 2160, fps: 60, hdr: true, tone: 'zscale', from: 'youtube', wanted: '2160', encoder: 'cpu', failedEncoder: null, ...patch }) as ClipOrigin
const clip = (from: ClipOrigin | null, fileName: string | null = 'a.mp4'): Clip => ({ fileName, origin: from }) as Clip
const group = (patch: Partial<SourceSummary>): SourceSummary => ({ tier: 2160, fps: 60, hdr: true, tone: 'zscale', from: 'youtube', missed: null, count: 1, ...patch }) as SourceSummary

describe('чесний підсумок', () => {
  it('секунди пише комою, як решту чисел', () => {
    expect([formatSeconds(1), formatSeconds(26.24), formatSeconds(0.55)]).toEqual(['1,0', '26,2', '0,6'])
  })

  it('групує кліпи за справжнім джерелом і називає те, чого не було', () => {
    const fallback = origin({ tier: 1440, encoder: 'cpu', failedEncoder: 'amf' })
    expect(clipsSummary([clip(origin()), clip(fallback), clip(origin()), clip(origin(), null), clip(null)])).toBe(
      '2 кліпи з 2160p60 HDR→SDR · 1 кліп з 1440p60 HDR→SDR (2160p недоступно) · Енкодер: CPU (libx264) · Енкодер: CPU (libx264), бо AMD AMF не впорався'
    )
  })

  it('кліп із легкої копії та перехід у 8 біт без zscale видно окремо', () => {
    expect(clipsSummary([clip(origin({ tier: 720, hdr: false, tone: 'none', from: 'proxy', wanted: '720', encoder: null }))])).toBe('1 кліп з 720p60 (з легкої копії)')
    expect(clipsSummary([clip(origin({ tone: 'plain', encoder: null }))])).toBe('1 кліп з 2160p60 HDR→SDR (без zscale, перевірте колір)')
    expect(clipsSummary([clip(origin({ tone: 'none', wanted: 'best', encoder: null }))])).toBe('1 кліп з 2160p60 HDR')
  })

  it('підсумок ролика описує готовий файл, а не налаштування', () => {
    const result = { media: { width: 1080, height: 1920, fps: 59.94, codec: 'h264', bitDepth: 8 }, mbps: 21.43, durationSec: 26.24, sources: [group({ count: 4 }), group({ tier: 1440, missed: '2160' })], encoder: 'cpu', failedEncoder: 'amf' } as unknown as RenderResult
    expect(renderSummary(result)).toBe('Експортовано: 1080×1920 · 59,9 fps · H.264 8-bit SDR · 21,4 Mbps · 26,2 с')
    expect(renderSources(result)).toBe('4 кліпи з 2160p60 HDR→SDR · 1 кліп з 1440p60 HDR→SDR (2160p недоступно) · Енкодер: CPU (libx264), бо AMD AMF не впорався')
  })
})
