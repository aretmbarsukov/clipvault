import type { Shot } from '@shared/ai'

/**
 * Підписи плиток малюємо самі, піксель за пікселем: фільтр drawtext є не в кожній збірці ffmpeg
 * і на Windows часто не знаходить шрифт.
 */
const GLYPHS: Record<string, string> = {
  '0': '01110 10001 10011 10101 11001 10001 01110',
  '1': '00100 01100 00100 00100 00100 00100 01110',
  '2': '01110 10001 00001 00010 00100 01000 11111',
  '3': '11111 00010 00100 00010 00001 10001 01110',
  '4': '00010 00110 01010 10010 11111 00010 00010',
  '5': '11111 10000 11110 00001 00001 10001 01110',
  '6': '00110 01000 10000 11110 10001 10001 01110',
  '7': '11111 00001 00010 00100 01000 01000 01000',
  '8': '01110 10001 10001 01110 10001 10001 01110',
  '9': '01110 10001 10001 01111 00001 00010 01100',
  '#': '01010 01010 11111 01010 11111 01010 01010',
  ':': '00000 00100 00100 00000 00100 00100 00000',
  '-': '00000 00000 00000 11111 00000 00000 00000',
  '|': '00100 00100 00100 00100 00100 00100 00100',
  A: '01110 10001 10001 11111 10001 10001 10001',
  B: '11110 10001 10001 11110 10001 10001 11110',
  C: '01110 10001 10000 10000 10000 10001 01110',
  D: '11100 10010 10001 10001 10001 10010 11100'
}
const STEP = 6
const HEIGHT = 7

export interface Grid {
  cols: number
  rows: number
  tileWidth: number
  tileHeight: number
}

/** Вертикальному відео потрібні високі плитки, інакше машина на них замала. */
export const gridFor = (vertical: boolean): Grid =>
  vertical ? { cols: 4, rows: 2, tileWidth: 320, tileHeight: 568 } : { cols: 4, rows: 4, tileWidth: 320, tileHeight: 180 }

const clock = (ms: number): string => `${String(Math.floor(ms / 60_000)).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`

/** «#12|12:34-12:41|-12DB»; кадри однієї сцени мають літери: #12A, #12B. */
export function badgeText(shot: Pick<Shot, 'id' | 'startMs' | 'endMs' | 'loudnessDb'>, frame: number, frames: number): string {
  const loudness = shot.loudnessDb === null ? '--' : String(Math.round(shot.loudnessDb))
  return `#${shot.id}${frames > 1 ? 'ABC'[frame] : ''}|${clock(shot.startMs)}-${clock(shot.endMs)}|${loudness}DB`
}

/** Прозорий RGBA-шар на всю сітку з підписами у верхньому лівому куті плиток. */
export function renderBadges(texts: (string | null)[], grid: Grid): Buffer {
  const width = grid.cols * grid.tileWidth
  const layer = Buffer.alloc(width * grid.rows * grid.tileHeight * 4)
  const fill = (x0: number, y0: number, w: number, h: number, color: [number, number, number, number]): void => {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) layer.set(color, (y * width + x) * 4)
  }
  texts.forEach((text, index) => {
    if (!text) return
    const left = (index % grid.cols) * grid.tileWidth
    const top = Math.floor(index / grid.cols) * grid.tileHeight
    const split = text.indexOf('|')
    const scaleOf = (idScale: number) => (i: number): number => (i < split ? idScale : 2)
    const measure = (scale: (i: number) => number): number => [...text].reduce((sum, _, i) => sum + STEP * scale(i), 0)
    // Номер важливіший за решту, тому більший, доки влазить.
    const scale = measure(scaleOf(3)) + 6 <= grid.tileWidth ? scaleOf(3) : scaleOf(2)
    const height = HEIGHT * scale(0)
    fill(left, top, Math.min(grid.tileWidth, measure(scale) + 4), height + 6, [0, 0, 0, 255])
    let x = left + 3
    ;[...text].forEach((char, i) => {
      const size = scale(i)
      const y = top + 3 + height - HEIGHT * size
      GLYPHS[char]?.split(' ').forEach((row, r) =>
        [...row].forEach((bit, c) => bit === '1' && fill(x + c * size, y + r * size, size, size, i < split ? [255, 221, 0, 255] : [255, 255, 255, 255]))
      )
      x += STEP * size
    })
  })
  return layer
}
