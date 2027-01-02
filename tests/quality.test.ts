import { describe, expect, it } from 'vitest'
import { availableLabels, chooseStream, shortSide, streamLabel, streamWarnings, tierOf, type DownloadWish } from '@shared/quality'
import { buildFormat, parseMeta } from '../src/main/services/ytdlp'

type Range = 'SDR' | 'HLG' | 'HDR10'
const CODECS = { avc1: 'avc1.640028', vp9: 'vp09.00.51.08', av1: 'av01.0.13M.08' }
/** «2160p60 vp9 HLG»: один рядок списку форматів yt-dlp. */
function format(text: string, { vertical = false, ...extra }: { vertical?: boolean } & Record<string, unknown> = {}): object {
  const [size = '', codec = 'vp9', range = 'SDR'] = text.split(' ')
  const [short = 0, fps = 30] = size.split('p').map(Number)
  const long = Math.round((short * 16) / 9 / 2) * 2
  return {
    format_id: text.replaceAll(' ', '-'),
    protocol: 'https',
    url: 'https://x/',
    vcodec: CODECS[codec as keyof typeof CODECS],
    acodec: 'none',
    dynamic_range: range as Range,
    fps,
    width: vertical ? short : long,
    height: vertical ? long : short,
    ...extra
  }
}
const meta = (formats: object[], duration = 600) => parseMeta(JSON.stringify({ title: 't', duration, formats: [{ format_id: '251', vcodec: 'none', acodec: 'opus', protocol: 'https', filesize: 9_000_000 }, ...formats] }))
const list = (texts: string[], vertical = false) => meta(texts.map((text) => format(text, { vertical }))).streams
const wish = (patch: Partial<DownloadWish> = {}): DownloadWish => ({ quality: '2160', fpsCap: 'auto', color: 'sdr', ...patch })
const pick = (texts: string[], patch: Partial<DownloadWish> = {}, toneMapping = true, vertical = false): string | null =>
  chooseStream(list(texts, vertical), wish(patch), toneMapping)?.stream.id ?? null

const LADDER = ['720p30 avc1', '720p60 avc1', '1080p60 avc1', '1080p60 vp9', '1080p60 av1', '1440p60 vp9', '1440p60 av1', '2160p60 vp9', '2160p60 av1']
/** Типовий HDR-ролик: вище 1080p звичайних кольорів немає. */
const HDR_LADDER = ['720p60 avc1', '1080p60 avc1', '1080p60 vp9 HLG', '1440p60 vp9 HLG', '2160p60 vp9 HLG', '2160p60 av1 HLG']

describe('вибір потоку за коротшою стороною', () => {
  it.each([['горизонтальне', false], ['вертикальне 9:16', true]])('%s відео на кожній якості', (_, vertical) => {
    expect(pick(LADDER, { quality: '720' }, true, vertical)).toBe('720p60-avc1')
    expect(pick(LADDER, { quality: '1080' }, true, vertical)).toBe('1080p60-avc1')
    expect(pick(LADDER, { quality: '1440' }, true, vertical)).toBe('1440p60-vp9')
    expect(pick(LADDER, { quality: '2160' }, true, vertical)).toBe('2160p60-vp9')
    expect(pick([...LADDER, '4320p60 av1'], { quality: 'best' }, true, vertical)).toBe('4320p60-av1')
  })
  it('вертикальний 1080×1920 не падає до 608×1080', () => {
    const streams = list(['608p30 avc1', '1080p30 avc1'], true)
    const { stream } = chooseStream(streams, wish({ quality: '1080' }), true)!
    expect([stream.width, stream.height]).toEqual([1080, 1920])
  })
  it('широке 21:9 вважає тією якістю, якою її називає YouTube', () => {
    const [stream] = meta([format('2160p24 vp9', { width: 3840, height: 1608 })]).streams
    expect([shortSide(stream!), tierOf(stream!)]).toEqual([1608, 2160])
    expect(chooseStream([stream!], wish(), true)!.missed).toBe(false)
  })
  it('якщо потрібної якості немає, бере найближчу нижчу й чесно каже про це', () => {
    const choice = chooseStream(list(['720p60 avc1', '1080p60 avc1']), wish(), true)!
    expect(choice).toMatchObject({ missed: true, stream: { id: '1080p60-avc1' } })
    expect(streamWarnings(choice, list(['720p60 avc1', '1080p60 avc1']), wish())).toEqual(['У джерелі немає 2160p, тому буде 1080p60'])
  })
  it('коли все вище за обране, бере найменше, а без потоків повертає null', () => {
    expect(pick(['1440p60 vp9', '2160p60 vp9'], { quality: '720' })).toBe('1440p60-vp9')
    expect(pick([])).toBeNull()
  })
  it('порядок кодеків за рівних умов: H.264, VP9, AV1', () => {
    expect(pick(['1080p30 av1', '1080p30 vp9', '1080p30 avc1'], { quality: '1080' })).toBe('1080p30-avc1')
    expect(pick(['1080p30 av1', '1080p30 vp9'], { quality: '1080' })).toBe('1080p30-vp9')
  })
  it('не бере кадри, домальовані нейромережею YouTube', () => {
    const streams = meta([format('1080p30 avc1'), format('2160p30 vp9', { format_id: '313-sr', format_note: '2160p, AI-upscaled' })]).streams
    expect(chooseStream(streams, wish(), true)).toMatchObject({ missed: true, stream: { height: 1080 } })
  })
})

describe('HDR у 2K та 4K', () => {
  it('із zscale бере справжні 2160p HDR, а не падає до 1080p SDR', () => {
    expect(chooseStream(list(HDR_LADDER), wish(), true)).toMatchObject({ tone: 'zscale', missed: false, stream: { id: '2160p60-vp9-HLG', range: 'HLG' } })
    expect(pick(HDR_LADDER, { quality: '1440' })).toBe('1440p60-vp9-HLG')
  })
  it('якщо на цій якості є звичайний SDR, HDR не чіпає', () => {
    expect(chooseStream(list(HDR_LADDER), wish({ quality: '1080' }), true)).toMatchObject({ tone: 'none', stream: { id: '1080p60-avc1' } })
    expect(pick(['2160p60 vp9 HLG', '2160p60 av1'])).toBe('2160p60-av1')
  })
  it('без zscale бере найвищий SDR і пояснює чому', () => {
    const choice = chooseStream(list(HDR_LADDER), wish(), false)!
    expect(choice).toMatchObject({ tone: 'none', missed: true, stream: { id: '1080p60-avc1' } })
    expect(streamWarnings(choice, list(HDR_LADDER), wish())).toEqual(['2160p60 у цьому відео є лише в HDR, тому буде 1080p60'])
  })
  it('без zscale і без жодного SDR лишається простий перехід у 8 біт', () => {
    expect(chooseStream(list(['1440p60 vp9 HLG', '2160p60 vp9 HDR10']), wish(), false)).toMatchObject({ tone: 'plain', stream: { range: 'PQ', height: 2160 } })
  })
  it('«Тільки нативний SDR» не бере HDR за жодних умов', () => {
    expect(chooseStream(list(HDR_LADDER), wish({ color: 'native' }), true)).toMatchObject({ tone: 'none', missed: true, stream: { id: '1080p60-avc1' } })
    expect(pick(['2160p60 vp9 HLG'], { color: 'native' })).toBeNull()
  })
  it('«Оригінал HDR» бере HDR без перетворення, а без HDR лишає SDR', () => {
    expect(chooseStream(list([...HDR_LADDER, '2160p60 vp9']), wish({ color: 'hdr' }), true)).toMatchObject({ tone: 'none', stream: { id: '2160p60-vp9-HLG' } })
    expect(pick(LADDER, { color: 'hdr' })).toBe('2160p60-vp9')
  })
  it('пізнає HDR за кодеком, навіть якщо dynamic_range не вказано', () => {
    const streams = meta([format('2160p60 vp9', { vcodec: 'vp09.02.51.10', dynamic_range: null })]).streams
    expect(streams[0]!.range).not.toBe('SDR')
  })
})

describe('частота кадрів', () => {
  const MIXED = ['1080p30 avc1', '1440p30 vp9', '1440p60 vp9']
  it('типово бере 60 fps, «До 30» бере 30, якщо вони є', () => {
    expect(pick(MIXED, { quality: '1440' })).toBe('1440p60-vp9')
    expect(pick(MIXED, { quality: '1440', fpsCap: '30' })).toBe('1440p30-vp9')
    expect(pick(MIXED, { quality: '1440', fpsCap: '60' })).toBe('1440p60-vp9')
  })
  it('обмеження fps не псує роздільну здатність: зайві кадри приберемо локально', () => {
    const streams = list(['480p30 avc1', '1080p60 avc1'])
    const choice = chooseStream(streams, wish({ quality: '1080', fpsCap: '30' }), true)!
    expect(choice.stream.id).toBe('1080p60-avc1')
    expect(streamWarnings(choice, streams, wish({ quality: '1080', fpsCap: '30' }))).toEqual(['У джерелі лише 60 fps, кліпи буде збережено в 30 fps'])
  })
  it('підказує, у якій якості є 60 кадрів', () => {
    const choice = chooseStream(list(MIXED), wish({ quality: '1080' }), true)!
    expect(streamWarnings(choice, list(MIXED), wish({ quality: '1080' }))).toEqual(['60 fps у цьому відео є лише в 1440p'])
  })
})

describe('що доступно у джерелі', () => {
  it('перелічує якості від найвищої з fps і кольором', () => {
    expect(availableLabels(list(['360p30 avc1', ...HDR_LADDER.filter((f) => f !== '1080p60 vp9 HLG')]))).toEqual(['2160p60 HDR', '1440p60 HDR', '1080p60 SDR', '720p60 SDR'])
    expect(availableLabels(list(['2160p60 vp9 HLG', '2160p60 vp9']))).toEqual(['2160p60 SDR+HDR'])
    expect(availableLabels(list(['240p30 avc1', '360p30 avc1']))).toEqual(['360p30 SDR'])
    expect(streamLabel(list(['1440p60 vp9 HLG'])[0]!)).toBe('1440p60 HDR')
  })
  it('бере розмір із filesize, filesize_approx або бітрейту', () => {
    const sizes = (extra: object) => meta([format('1080p30 avc1', { ...extra })]).streams[0]!.bytes
    expect(sizes({ filesize: 100 })).toBe(100)
    expect(sizes({ filesize_approx: 200 })).toBe(200)
    expect(sizes({ tbr: 8000 })).toBe(600_000_000)
    expect(sizes({})).toBeNull()
    expect(meta([format('1080p30 avc1')]).audioBytes).toBe(9_000_000)
  })
  it('прямим потокам дає перевагу над HLS, а змішані бере лише без кращих', () => {
    expect(meta([format('1080p30 avc1', { protocol: 'm3u8_native', format_id: 'hls' }), format('720p30 avc1')]).streams.map((s) => s.id)).toEqual(['720p30-avc1'])
    expect(meta([format('360p30 avc1', { acodec: 'mp4a.40.2' })]).streams).toHaveLength(1)
    expect(meta([format('360p30 avc1', { acodec: 'mp4a.40.2', format_id: '18' }), format('720p30 avc1')]).streams).toHaveLength(1)
  })
})

describe('вираз формату для yt-dlp', () => {
  const base = { vertical: false, noAudio: false, toneMapping: true }
  it('спершу точний номер потоку, далі безпечні запасні', () => {
    expect(buildFormat(wish(), { ...base, streamId: '337' })).toBe('337+bestaudio/337/bestvideo[height<=2160]+bestaudio/best')
  })
  it('для вертикального відео якість обмежує ширина', () => {
    expect(buildFormat(wish({ quality: '1080' }), { ...base, vertical: true })).toBe('bestvideo[width<=1080]+bestaudio/best')
  })
  it('SDR стоїть першим лише там, де HDR перетворити нічим або не можна', () => {
    expect(buildFormat(wish({ quality: '1440' }), { ...base, toneMapping: false })).toBe('bestvideo[height<=1440][dynamic_range=SDR]+bestaudio/bestvideo[height<=1440]+bestaudio/best')
    expect(buildFormat(wish({ color: 'native', quality: 'best' }), base)).toBe('bestvideo[dynamic_range=SDR]+bestaudio/best[dynamic_range=SDR]')
    expect(buildFormat(wish({ color: 'hdr', quality: 'best' }), { ...base, noAudio: true })).toBe('bestvideo/best')
  })
})
