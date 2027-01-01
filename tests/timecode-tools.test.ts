import { describe, expect, it } from 'vitest'
import { appendLines, chapterLines, removeLine, shiftTimecodes, sortTimecodes, topMoments } from '@shared/timecode-tools'
import { parseTimecodes } from '@shared/timecodes'
import { concatList } from '../src/main/services/ffmpeg'

describe('інструменти таймкодів', () => {
  it('сортує разом із коментарями й не губить рядки з помилками', () => {
    expect(sortTimecodes('# фінал\n0:30-0:40 b\n\n0:05-0:08 a\nщось')).toBe('0:05-0:08 a\n# фінал\n0:30-0:40 b\nщось\n')
  })
  it('зсуває в межах відео й не чіпає решту тексту', () => {
    const text = '# нотатка\n0:00-0:10 a\n0:50-0:59,5\n0:20-0:21 c'
    expect(parseTimecodes(shiftTimecodes(text, -1000, 1000, 60)).segments.map((s) => [s.startMs, s.endMs])).toEqual([
      [0, 11_000],
      [49_000, 60_000],
      [19_000, 22_000]
    ])
    expect(shiftTimecodes(text, 1000, -1000, 60).split('\n')).toEqual(['# нотатка', expect.stringMatching(/ a$/), expect.any(String), '0:20-0:21 c'])
  })
  it('додає та прибирає рядки', () => {
    expect(appendLines('', ['0:01-0:02'])).toBe('0:01-0:02\n')
    expect(appendLines('a\n\n', ['b', 'c'])).toBe('a\nb\nc\n')
    expect(removeLine('a\nb\nc', 2)).toBe('a\nc')
  })
  it('розділи й топ-моменти стають правильними таймкодами', () => {
    const chapters = chapterLines([
      { startSec: 0, endSec: 75.5, title: 'Вступ 1:00 - 2:00' },
      { startSec: 75.5, endSec: 3700, title: '' }
    ])
    const parsed = parseTimecodes(chapters.join('\n'), 3700)
    expect(parsed.issues).toEqual([])
    expect(parsed.segments.map((s) => [s.startMs, s.endMs])).toEqual([[0, 75_500], [75_500, 3_700_000]])

    const heatmap = Array.from({ length: 100 }, (_, i) => ({
      startSec: i * 6,
      endSec: i * 6 + 6,
      value: i === 0 ? 1 : i === 50 ? 0.9 : i === 51 ? 0.85 : i === 20 ? 0.7 : 0.1
    }))
    const moments = topMoments(heatmap, 2)
    expect(parseTimecodes(moments.join('\n'), 600).segments).toMatchObject([
      { startMs: 116_000, endMs: 130_000, label: 'топ 2' },
      { startMs: 296_000, endMs: 310_000, label: 'топ 1' }
    ])
    expect(topMoments([])).toEqual([])
  })
  it('екранує шляхи для склейки', () => {
    expect(concatList(["C:\\Відео\\it's.mp4"])).toBe("file 'C:/Відео/it'\\''s.mp4'\n")
  })
})
