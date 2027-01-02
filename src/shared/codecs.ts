/** Поєднання контейнера й кодека, які YouTube віддає прямими потоками, і рядок для canPlayType. */
export const CODEC_MIME = {
  'mp4/h264': 'video/mp4; codecs="avc1.640028"',
  'mp4/av1': 'video/mp4; codecs="av01.0.08M.08"',
  'mp4/vp9': 'video/mp4; codecs="vp09.00.40.08"',
  'webm/vp9': 'video/webm; codecs="vp9"',
  'webm/vp8': 'video/webm; codecs="vp8"',
  'webm/av1': 'video/webm; codecs="av01.0.08M.08"',
  'mp4/aac': 'audio/mp4; codecs="mp4a.40.2"',
  'webm/opus': 'audio/webm; codecs="opus"',
  'webm/vorbis': 'audio/webm; codecs="vorbis"'
} as const

export type CodecKey = keyof typeof CODEC_MIME
/** Що справді вміє відтворювати ця збірка Electron. */
export type CodecSupport = Record<CodecKey, boolean>

export const detectSupport = (canPlay: (mime: string) => string): CodecSupport =>
  Object.fromEntries(Object.entries(CODEC_MIME).map(([key, mime]) => [key, canPlay(mime) !== ''])) as CodecSupport
