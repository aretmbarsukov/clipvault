import type { Grid } from './badges'

/** Кілька кадрів за один запуск ffmpeg: перемотка на вході швидка, а запускати його на кожен кадр довго. */
export const buildKeyframeArgs = (input: string, frames: { timeMs: number; output: string }[]): string[] => [
  '-y',
  '-hide_banner',
  '-loglevel',
  'error',
  ...frames.flatMap(({ timeMs }) => ['-ss', (timeMs / 1000).toFixed(3), '-i', input]),
  ...frames.flatMap(({ output }, i) => ['-map', `${i}:v:0`, '-frames:v', '1', '-q:v', '3', '-update', '1', output])
]

/** Сітка з готових кадрів. badges це сирий RGBA-шар із підписами на всю сітку. */
export function buildSheetArgs(images: string[], badges: string, grid: Grid, output: string): string[] {
  const { cols, rows, tileWidth: w, tileHeight: h } = grid
  // Неповну сітку обрізаємо до зайнятих рядків, щоб не платити токенами за чорноту.
  const size = `${cols * w}x${rows * h}`
  const used = Math.ceil(images.length / cols) * h
  const tiles = images.map((_, i) => `[${i}:v]scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1[t${i}]`)
  const overlays = images.map((_, i) => `[${i ? `o${i - 1}` : 'bg'}][t${i}]overlay=${(i % cols) * w}:${Math.floor(i / cols) * h}[o${i}]`)
  return [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    ...images.flatMap((path) => ['-i', path]),
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgba',
    '-s',
    size,
    '-i',
    badges,
    '-filter_complex',
    [`color=black:s=${size}:r=1,format=yuv444p[bg]`, ...tiles, ...overlays, `[o${images.length - 1}][${images.length}:v]overlay=0:0,crop=${cols * w}:${used}:0:0,format=yuvj420p[out]`].join(';'),
    '-map',
    '[out]',
    '-frames:v',
    '1',
    '-q:v',
    '3',
    '-update',
    '1',
    output
  ]
}

/** Фото користувача: зменшуємо й прибираємо метадані, зокрема координати зйомки. */
export const buildPhotoArgs = (input: string, output: string): string[] => [
  '-y',
  '-hide_banner',
  '-loglevel',
  'error',
  '-i',
  input,
  '-frames:v',
  '1',
  '-vf',
  "scale='min(1024,iw)':'min(1024,ih)':force_original_aspect_ratio=decrease,format=yuvj420p",
  '-map_metadata',
  '-1',
  '-q:v',
  '3',
  '-update',
  '1',
  output
]
