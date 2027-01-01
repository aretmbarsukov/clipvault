import { describe, expect, it } from 'vitest'
import { fileTime, formatTime, parseTimecodes } from '@shared/timecodes'
import { parseYouTubeId } from '@shared/youtube'

const one = (line: string, duration: number | null = null) => parseTimecodes(line, duration)

describe('parseTimecodes', () => {
  it.each([
    ['01:20-01:45', ''],
    ['00:01:20 - 00:01:45', ''],
    ['1:20–1:45', ''],
    ['  1:20  —  1:45  ', ''],
    ['01:20-01:45 entry drift', 'entry drift'],
    ['01:20 − 01:45 - entry drift', 'entry drift'],
    ['01:20\u00A0-\u00A001:45\tдрифт', 'дрифт']
  ])('розуміє %j', (line, label) => {
    const { segments, issues } = one(line)
    expect(issues).toEqual([])
    expect(segments).toMatchObject([{ startMs: 80_000, endMs: 105_000, label }])
  })

  it('ігнорує порожні рядки й коментарі, але зберігає номери', () => {
    const { segments, issues, totalMs } = one('# інтро\r\n\r\n0:10-0:20\n  # ще\n1:00-1:30')
    expect(issues).toEqual([])
    expect(segments.map((s) => s.line)).toEqual([3, 5])
    expect(totalMs).toBe(40_000)
  })

  it('пояснює кожен невалідний рядок', () => {
    const { segments, issues } = one('0:20-0:10\n0:10-0:10\nабв\n0:75-1:20\n0:01-0:05\n00:01 - 00:05 інша мітка\n0:30-5:00\n01:20-01:455', 100)
    expect(segments).toHaveLength(1)
    expect(issues.map((i) => i.line)).toEqual([1, 2, 3, 4, 6, 7, 8])
    expect(issues[4]!.message).toBe('дублює рядок 5')
    expect(issues[5]!.message).toContain('01:40')
  })

  it('підтримує години, дробові секунди й хвилини понад 59', () => {
    expect(one('1:02:03.5-1:02:04').segments[0]).toMatchObject({ startMs: 3_723_500, endMs: 3_724_000 })
    expect(one('75:20-75:30').segments[0]!.startMs).toBe(4_520_000)
  })

  it('форматує час', () => {
    expect(formatTime(80_000)).toBe('01:20')
    expect(formatTime(3_723_500)).toBe('1:02:03.5')
    expect(fileTime(80_000)).toBe('01.20')
    expect(fileTime(3_723_500)).toBe('1.02.03,5')
  })
})

describe('parseYouTubeId', () => {
  it.each([
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL1&t=10',
    'youtu.be/dQw4w9WgXcQ?si=x',
    'https://youtube.com/shorts/dQw4w9WgXcQ',
    'https://m.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://www.youtube.com/live/dQw4w9WgXcQ'
  ])('приймає %s', (url) => expect(parseYouTubeId(url)).toBe('dQw4w9WgXcQ'))
  it.each(['', '--exec calc', 'https://evil.com/watch?v=dQw4w9WgXcQ', 'https://youtube.com/@channel', 'https://youtube.com/watch?v=short'])(
    'відхиляє %j',
    (url) => expect(parseYouTubeId(url)).toBeNull()
  )
})
