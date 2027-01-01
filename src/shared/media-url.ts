export const MEDIA_SCHEME = 'clipvault-media'

export const previewUrl = (videoId: string): string => `${MEDIA_SCHEME}://media/preview/${videoId}`
/** version змінюється разом із файлом, щоб плеєр не показував стару копію з кешу. */
export const clipUrl = (projectId: string, sourceId: string, clipId: string, version: number): string =>
  `${MEDIA_SCHEME}://media/clip/${projectId}/${sourceId}/${clipId}?v=${version}`
