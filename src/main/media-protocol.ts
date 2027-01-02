import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { protocol } from 'electron'
import { MEDIA_SCHEME } from '@shared/media-url'

/** Має викликатися до готовності застосунку. */
export function registerMediaScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: MEDIA_SCHEME, privileges: { standard: true, secure: true, stream: true } }])
}

/** Віддає плеєру файли проєктів. Шлях обирає main за ідентифікаторами, renderer його не передає. */
export function serveMedia(resolvePath: (parts: string[]) => string | null): void {
  protocol.handle(MEDIA_SCHEME, async (request) => {
    try {
      const path = resolvePath(new URL(request.url).pathname.split('/').filter(Boolean).map(decodeURIComponent))
      const info = path ? await stat(path).catch(() => null) : null
      if (!path || !info?.isFile()) return new Response(null, { status: 404 })

      // Без підтримки Range плеєр не зміг би перемотувати.
      const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') ?? '')
      const start = range?.[1] ? Number(range[1]) : range?.[2] ? Math.max(0, info.size - Number(range[2])) : 0
      const end = range?.[1] && range[2] ? Math.min(Number(range[2]), info.size - 1) : info.size - 1
      if (start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${info.size}` } })
      return new Response(Readable.toWeb(createReadStream(path, { start, end })) as ReadableStream, {
        status: range ? 206 : 200,
        headers: {
          'Content-Type': path.endsWith('.jpg') ? 'image/jpeg' : path.endsWith('.webm') ? 'video/webm' : 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
          'Content-Length': String(end - start + 1),
          ...(range ? { 'Content-Range': `bytes ${start}-${end}/${info.size}` } : {})
        }
      })
    } catch {
      return new Response(null, { status: 400 })
    }
  })
}
