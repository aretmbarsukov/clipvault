import { describe, expect, it } from 'vitest'
import { CODEC_MIME, detectSupport, type CodecSupport } from '@shared/codecs'
import { cookieHeader, parseFormats, planPreview } from '../src/main/services/formats'

const all = detectSupport(() => 'probably')
const noH264: CodecSupport = detectSupport((mime) => (/avc1|mp4a/.test(mime) ? '' : 'probably'))

const expire = 1_900_000_000
const url = (id: string): string => `https://rr1.googlevideo.com/videoplayback?expire=${expire}&itag=${id}`
const video = (id: string, height: number, vcodec: string, extra: object = {}): object => ({
  format_id: id, url: url(id), protocol: 'https', ext: /^(avc1|av01)/.test(vcodec) ? 'mp4' : 'webm', vcodec, acodec: 'none',
  width: Math.round((height * 16) / 9), height, fps: 30, dynamic_range: 'SDR', http_headers: { 'User-Agent': 'yt' }, ...extra
})
const audio = (id: string, ext: string, acodec: string, abr: number, extra: object = {}): object => ({
  format_id: id, url: url(id), protocol: 'https', ext, vcodec: 'none', acodec, abr, language_preference: -1, ...extra
})
/** Схоже на справжній список YouTube для 4K HDR відео. */
const youtube = [
  { format_id: 'sb0', url: 'https://i.ytimg.com/sb/x', protocol: 'mhtml', ext: 'mhtml', vcodec: 'none', acodec: 'none' },
  audio('140', 'm4a', 'mp4a.40.2', 129),
  audio('251', 'webm', 'opus', 135),
  audio('251-drc', 'webm', 'opus', 135),
  { ...video('18', 360, 'avc1.42001E'), acodec: 'mp4a.40.2' },
  video('135', 480, 'avc1.4D401F'), video('244', 480, 'vp9'),
  video('136', 720, 'avc1.4D401F'), video('247', 720, 'vp9'), video('398', 720, 'av01.0.05M.08'),
  video('302', 720, 'vp9', { fps: 60 }),
  video('334', 720, 'vp09.02.31.10', { fps: 60, dynamic_range: 'HDR10' }),
  video('137', 1080, 'avc1.640028'), video('248', 1080, 'vp9'),
  video('313', 2160, 'vp9'), video('701', 2160, 'av01.0.13M.10', { dynamic_range: 'HLG' }),
  { ...video('301', 1080, 'avc1.64002A'), protocol: 'm3u8_native', acodec: 'mp4a.40.2', url: 'https://manifest.googlevideo.com/api/manifest/hls_playlist/x.m3u8' },
  { ...video('999', 720, 'vp9'), protocol: 'http_dash_segments', fragments: [{ url: 'https://x' }] }
]
const formats = parseFormats(youtube)
const ids = (plans: ReturnType<typeof planPreview>): string[] => plans.map((p) => `${p.video.id}+${p.audio?.id ?? ''}`)

describe('формати для перегляду', () => {
  it('відкидає HLS, DASH-фрагменти, обкладинки, HDR та 10 біт', () => {
    const kept = formats.map((f) => f.id)
    for (const id of ['301', '999', 'sb0', '334', '701']) expect(kept).not.toContain(id)
    expect(parseFormats([video('x', 720, 'vp09.02.31.10', { dynamic_range: null }), video('y', 720, 'av01.0.05M.10', { dynamic_range: null })])).toEqual([])
    expect(parseFormats([{ ...video('z', 720, 'vp9'), url: 'https://manifest.googlevideo.com/api/manifest/dash/x' }])).toEqual([])
    expect(parseFormats(undefined)).toEqual([])
  })

  it('читає термін дії адреси та заголовки', () => {
    expect(formats.find((f) => f.id === '136')).toMatchObject({ expiresAt: expire * 1000, headers: { 'User-Agent': 'yt' }, contentType: 'video/mp4' })
  })

  it('бере обрану якість, 30 fps і оригінальний звук', () => {
    expect(ids(planPreview(formats, all, '720'))[0]).toBe('136+251')
    expect(ids(planPreview(formats, all, '1080'))[0]).toBe('137+251')
    expect(ids(planPreview(formats, all, '360'))[0]).toBe('18+')
  })

  it('без H.264 та AAC обирає VP9 + Opus і ніколи не пропонує itag 18', () => {
    const plans = ids(planPreview(formats, noH264, '720'))
    expect(plans[0]).toBe('247+251')
    expect(plans.join()).not.toMatch(/\b(18|135|136|137|140)\b/)
  })

  it('ніколи не бере 4K, навіть коли іншого немає', () => {
    for (const quality of ['360', '480', '720', '1080'] as const) expect(ids(planPreview(formats, all, quality)).join()).not.toContain('313')
    expect(planPreview(parseFormats([video('313', 2160, 'vp9')]), all, '1080')).toEqual([])
  })

  it('60 fps лише тоді, коли 30 немає', () => {
    expect(ids(planPreview(parseFormats([video('a', 720, 'vp9', { fps: 60 }), video('b', 480, 'vp9')]), all, '720'))[0]).toBe('a+')
  })

  it('спускається до нижчої якості, коли формат не відтворився', () => {
    const exclude = ['136', '247', '398', '302']
    expect(ids(planPreview(formats, all, '720', exclude))[0]).toBe('135+251')
    expect(planPreview(formats, all, '720', [...exclude, '251'])[0]!.audio!.id).toBe('140')
  })

  it('дубльована доріжка поступається оригінальній', () => {
    const list = parseFormats([
      video('247', 720, 'vp9'),
      audio('251-0', 'webm', 'opus', 160, { language_preference: -1 }),
      audio('251-1', 'webm', 'opus', 120, { language_preference: 10 })
    ])
    expect(planPreview(list, all, '720')[0]!.audio!.id).toBe('251-1')
  })

  it('вертикальне відео рахує за меншою стороною', () => {
    const list = parseFormats([video('v', 1920, 'vp9', { width: 1080 }), video('w', 1280, 'vp9', { width: 720 })])
    expect(planPreview(list, all, '720')[0]!.video.id).toBe('w')
  })

  it('питає браузер про кожен кодек', () => {
    const asked: string[] = []
    detectSupport((mime) => (asked.push(mime), ''))
    expect(asked).toEqual(Object.values(CODEC_MIME))
  })

  it('cookies йдуть лише на свій домен', () => {
    const cookies = 'SID=abc=1; Domain=.youtube.com; Path=/; Secure; Expires=123; G=2; Domain=.googlevideo.com; Path=/'
    expect(cookieHeader(cookies, 'rr1.googlevideo.com')).toBe('G=2')
    expect(cookieHeader(cookies, 'www.youtube.com')).toBe('SID=abc=1')
  })
})
