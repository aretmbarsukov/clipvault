import { execFile } from 'node:child_process'
import { chmodSync, createReadStream, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { VideoMeta } from '@shared/types'
import { parseMeta } from '../../src/main/services/ytdlp'

const exec = promisify(execFile)

/**
 * sdr: є SDR і HDR; hdrOnly: лише AV1 10-bit HLG; h264: готовий H.264 + AAC; ladder: 720p і 1080p;
 * fast: 60 fps + AAC, у якого перші 21 мс службові; reset: контейнер губить час початку, як це буває в YouTube.
 */
export type Scenario = 'sdr' | 'hdrOnly' | 'h264' | 'ladder' | 'reset' | 'fast'

export interface Fixture {
  command: Record<Scenario, string>
  server: Server
  /** Обмежує швидкість сервера, щоб устигнути зупинити завантаження. */
  setSlow(slow: boolean): void
  /** Сервер відповідає цим статусом замість даних, як YouTube на протухлу адресу. */
  setStatus(status: number | null): void
  /** Стільки наступних запитів отримають 403, далі все працює. */
  failNext(count: number): void
  meta: Record<Scenario, VideoMeta>
  /** Легкі копії всього відео, як після AI-розбору. */
  proxy: Record<'small' | 'hd' | 'silent', string>
}

/**
 * Локальна заміна YouTube: окремі відео- та аудіопотоки і сервер з підтримкою Range.
 * Обгортка підставляє їх замість адреси, решту робить справжній yt-dlp.
 * Номер кожного кадру записано на ньому двійковим кодом, а кожна секунда починається з біпу,
 * тому точність порізки можна перевірити до кадру. Тихий шум під біпами робить кожне місце звуку впізнаваним.
 */
export async function createFixture(dir: string, ytDlp: string): Promise<Fixture> {
  const ffmpeg = (...args: string[]) => exec('ffmpeg', ['-y', '-loglevel', 'error', ...args], { cwd: dir })
  const source = "color=s=440x248:r=30:d=40,format=gray,geq=lum='if(mod(floor(N/pow(2,floor(X/40))),2),235,16)'"
  const hlg = ['-pix_fmt', 'yuv420p10le', '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc']
  const vp9 = ['-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-g', '150', '-b:v', '300k']
  await Promise.all([
    ffmpeg('-f', 'lavfi', '-i', source, '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '150', 'h264.mp4'),
    ffmpeg('-f', 'lavfi', '-i', "aevalsrc='if(lt(mod(t,1),0.04),0.8*sin(2*PI*1000*t),0)+0.05*(random(0)*2-1)':s=48000:d=40", '-c:a', 'libopus', 'opus.webm')
  ])
  await Promise.all([
    ffmpeg('-f', 'lavfi', '-i', source.replace('r=30:d=40', 'r=60:d=34'), '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '300', 'fast.mp4'),
    ffmpeg('-i', 'h264.mp4', ...vp9, 'vp9.webm'),
    ffmpeg('-i', 'h264.mp4', ...hlg, ...vp9, '-profile:v', '2', 'vp9hdr.webm'),
    ffmpeg('-i', 'h264.mp4', ...hlg, '-c:v', 'libsvtav1', '-preset', '12', '-g', '150', 'av1hdr.mp4'),
    ffmpeg('-i', 'opus.webm', '-c:a', 'aac', 'aac.m4a'),
    ffmpeg('-i', 'h264.mp4', '-frames:v', '1', 'thumb.png'),
    ...[720, 1080].map((height) => ffmpeg('-i', 'h264.mp4', '-vf', `scale=${(height * 16) / 9}:${height}:flags=neighbor`, '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '150', `h264x${height}.mp4`))
  ])
  // Копія має інший кодек звуку й менший кадр, ніж оригінал.
  await Promise.all([
    ffmpeg('-i', 'h264.mp4', '-i', 'aac.m4a', '-map', '0:v', '-map', '1:a', '-c', 'copy', 'proxy.mp4'),
    ffmpeg('-i', 'h264x720.mp4', '-i', 'aac.m4a', '-map', '0:v', '-map', '1:a', '-c', 'copy', 'proxy720.mp4'),
    ffmpeg('-i', 'h264.mp4', '-c', 'copy', 'silent.mp4')
  ])

  let slow = false
  let status: number | null = null
  let failures = 0
  const server = createServer((request, response) => {
    if (status) return void response.writeHead(status).end()
    if (failures > 0) {
      failures--
      return void response.writeHead(403).end()
    }
    const path = join(dir, (request.url ?? '').replace(/[^\w.]/g, ''))
    const { size } = statSync(path)
    const range = /bytes=(\d+)-(\d*)/.exec(request.headers.range ?? '')
    const start = range ? Number(range[1]) : 0
    const end = range?.[2] ? Number(range[2]) : size - 1
    response.writeHead(range ? 206 : 200, {
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {})
    })
    const stream = createReadStream(path, { start, end, highWaterMark: slow ? 2048 : 65_536 })
    if (slow) {
      stream.on('data', () => {
        stream.pause()
        setTimeout(() => stream.resume(), 100)
      })
    }
    stream.pipe(response).on('error', () => {})
    response.on('close', () => stream.destroy())
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  const audio = (id: string, file: string, acodec: string) => ({ format_id: id, url: `${base}/${file}`, ext: file.split('.')[1], vcodec: 'none', acodec, protocol: 'http' })
  const video = (id: string, file: string, vcodec: string, dynamic_range = 'SDR', size = { width: 440, height: 248 }) => ({
    format_id: id, url: `${base}/${file}`, ext: file.split('.')[1], vcodec, acodec: 'none', dynamic_range, protocol: 'http', fps: 30, filesize: statSync(join(dir, file)).size, ...size
  })
  const formats: Record<Scenario, object[]> = {
    sdr: [audio('251', 'opus.webm', 'opus'), video('337', 'vp9hdr.webm', 'vp09.02.51.10', 'HLG'), video('313', 'vp9.webm', 'vp9')],
    hdrOnly: [audio('251', 'opus.webm', 'opus'), video('701', 'av1hdr.mp4', 'av01.0.13M.10', 'HLG')],
    h264: [audio('251', 'opus.webm', 'opus'), audio('140', 'aac.m4a', 'mp4a.40.2'), video('313', 'vp9.webm', 'vp9'), video('137', 'h264.mp4', 'avc1.640028')],
    ladder: [audio('140', 'aac.m4a', 'mp4a.40.2'), video('136', 'h264x720.mp4', 'avc1.64001F', 'SDR', { width: 1280, height: 720 }), video('137', 'h264x1080.mp4', 'avc1.640028', 'SDR', { width: 1920, height: 1080 })],
    fast: [audio('140', 'aac.m4a', 'mp4a.40.2'), { ...video('299', 'fast.mp4', 'avc1.64002a'), fps: 60 }],
    reset: [audio('251', 'opus.webm', 'opus'), video('313', 'vp9.webm', 'vp9')]
  }
  const command = {} as Record<Scenario, string>
  const meta = {} as Record<Scenario, VideoMeta>
  for (const scenario of Object.keys(formats) as Scenario[]) {
    const info = join(dir, `${scenario}.json`)
    writeFileSync(
      info,
      JSON.stringify({
        id: 'dQw4w9WgXcQ',
        title: 'Tokyo night drift, повний заїзд',
        channel: 'Test channel',
        duration: 40,
        thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
        extractor: 'youtube',
        extractor_key: 'Youtube',
        webpage_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        chapters: [
          { start_time: 0, end_time: 15, title: 'Старт' },
          { start_time: 15, end_time: 40, title: 'Дрифт' }
        ],
        heatmap: Array.from({ length: 20 }, (_, i) => ({ start_time: i * 2, end_time: i * 2 + 2, value: i === 0 ? 1 : i === 12 ? 0.9 : 0.1 + (i % 3) * 0.05 })),
        formats: formats[scenario]
      })
    )
    meta[scenario] = parseMeta(readFileSync(info, 'utf8'))
    command[scenario] = join(dir, `yt-dlp-${scenario}`)
    // Останні два аргументи це «--» та адреса.
    writeFileSync(
      command[scenario],
      `#!/bin/bash\n[ "$1" = --version ] && exec ${ytDlp} --version\n${scenario === 'reset' ? 'set -- "${@/-copyts /}"\n' : ''}exec ${ytDlp} "\${@:1:$#-2}" --load-info-json ${info}\n`
    )
    chmodSync(command[scenario], 0o755)
  }
  return { command, server, setSlow: (value) => (slow = value), setStatus: (value) => (status = value), failNext: (count) => (failures = count), meta, proxy: { small: join(dir, 'proxy.mp4'), hd: join(dir, 'proxy720.mp4'), silent: join(dir, 'silent.mp4') } }
}

/** Номери першого й останнього кадрів, їхня кількість і час першого біпу в секундах. */
export async function inspectClip(path: string): Promise<{ count: number; first: number; last: number; beep: number | null }> {
  const raw = async (...args: string[]): Promise<Buffer> =>
    (await promisify(execFile)('ffmpeg', ['-loglevel', 'error', '-i', path, ...args, '-'], { encoding: 'buffer', maxBuffer: 1 << 30 })).stdout
  const frames = await raw('-map', '0:v:0', '-vf', 'scale=440:248:flags=neighbor:out_range=tv,format=gray', '-fps_mode', 'passthrough', '-f', 'rawvideo')
  const size = 440 * 248
  const count = frames.length / size
  const read = (frame: number): number =>
    Array.from({ length: 11 }, (_, bit) => (frames[frame * size + 120 * 440 + bit * 40 + 20]! > 90 ? 1 << bit : 0)).reduce((a, b) => a + b, 0)
  const audio = await raw('-map', '0:a:0?', '-ac', '1', '-ar', '48000', '-f', 's16le').catch(() => Buffer.alloc(0))
  let beep: number | null = null
  for (let i = 0; i + 1 < audio.length && beep === null; i += 2) if (Math.abs(audio.readInt16LE(i)) > 6000) beep = i / 2 / 48_000
  return { count, first: read(0), last: read(count - 1), beep }
}
