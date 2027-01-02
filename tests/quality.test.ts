import { describe, expect, it } from 'vitest'
import { availableQuality, qualitySummary } from '@shared/media'
import { parseMeta } from '../src/main/services/ytdlp'

const video = (width: number, height: number, fps: number, vcodec = 'vp9') => ({ width, height, fps, vcodec })
const meta = (...formats: object[]) => parseMeta(JSON.stringify({ title: 't', formats }))

describe('якість і fps до завантаження', () => {
  it('бере найбільший fps кожної якості й ігнорує звук', () => {
    const m = meta({ vcodec: 'none', acodec: 'opus' }, video(1920, 1080, 30, 'avc1'), video(1920, 1080, 59.94), video(3840, 2160, 60))
    expect(m.qualities).toEqual([{ height: 2160, fps: 60 }, { height: 1080, fps: 60 }])
    expect(qualitySummary(m)).toBe('до 2160p, 60 fps')
  })
  it('показує перелік, якщо fps різний, і чесно каже, чого немає', () => {
    const m = meta(video(2560, 1440, 60), video(1920, 1080, 30), video(640, 360, 30))
    expect(qualitySummary(m)).toBe('1440p 60 fps, 1080p 30 fps')
    expect(availableQuality(m, '2160')).toBeNull()
    expect(availableQuality(m, '1440')).toEqual({ height: 1440, fps: 60 })
    expect(availableQuality(m, '1080')).toEqual({ height: 1080, fps: 30 })
    expect(availableQuality(m, 'best')?.height).toBe(1440)
  })
  it('розуміє вертикальні, широкі й дуже малі відео', () => {
    expect(availableQuality(meta(video(1080, 1920, 60)), '1080')).toEqual({ height: 1080, fps: 60 })
    expect(availableQuality(meta(video(3840, 1608, 24)), '2160')).toEqual({ height: 1608, fps: 24 })
    expect(qualitySummary(meta(video(426, 240, 30)))).toBe('до 240p')
    expect(qualitySummary(meta())).toBeNull()
  })
})
