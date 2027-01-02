import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StreamProxy } from '../src/main/stream-proxy'

const DATA = Buffer.from(Array.from({ length: 50_000 }, (_, i) => i % 251))

interface Seen {
  method: string
  path: string
  headers: IncomingHttpHeaders
  closed: boolean
}

let upstream: Server
let base: string
let seen: Seen[]
let handler: (request: IncomingMessage, response: ServerResponse) => void
let proxy: StreamProxy
const logs: string[] = []

/** Поводиться як googlevideo: Range, 206 та Content-Range. */
const serve = (incoming: IncomingMessage, response: ServerResponse): void => {
  const range = /bytes=(\d+)-(\d*)/.exec(incoming.headers.range ?? '')
  const start = Number(range?.[1] ?? 0)
  const end = Math.min(range?.[2] ? Number(range[2]) : Infinity, DATA.length - 1)
  if (start >= DATA.length) return void response.writeHead(416, { 'Content-Range': `bytes */${DATA.length}` }).end()
  response.writeHead(range ? 206 : 200, {
    'Content-Type': 'video/webm',
    'Content-Length': end - start + 1,
    ...(range ? { 'Content-Range': `bytes ${start}-${end}/${DATA.length}` } : {})
  })
  response.end(incoming.method === 'HEAD' ? undefined : DATA.subarray(start, end + 1))
}

const send = (url: string, options: { method?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> =>
  new Promise((resolve, reject) => {
    request(url, { method: options.method ?? 'GET', headers: options.headers, agent: false }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (c: Buffer) => chunks.push(c))
      response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks) }))
      response.on('error', reject)
    })
      .on('error', reject)
      .end()
  })

const open = (path = '/v', headers: Record<string, string> = {}): Promise<{ id: string; url: string }> =>
  proxy.register({ url: base + path, headers, contentType: 'video/mp4' })

beforeEach(async () => {
  seen = []
  handler = serve
  upstream = createServer((incoming, response) => {
    const entry: Seen = { method: incoming.method!, path: incoming.url!, headers: incoming.headers, closed: false }
    seen.push(entry)
    response.on('close', () => (entry.closed = !response.writableFinished))
    handler(incoming, response)
  })
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`
  proxy = new StreamProxy({ log: (text) => logs.push(text), chunkBytes: 20_000 })
})
afterEach(async () => {
  await proxy.close()
  upstream.closeAllConnections()
  await new Promise((resolve) => upstream.close(resolve))
})

describe('локальний проксі', () => {
  it('віддає точний діапазон зі статусом 206', async () => {
    const { url } = await open()
    const { status, headers, body } = await send(url, { headers: { Range: 'bytes=100-199' } })
    expect(status).toBe(206)
    expect(headers).toMatchObject({ 'content-range': `bytes 100-199/${DATA.length}`, 'content-length': '100', 'accept-ranges': 'bytes', 'content-type': 'video/webm' })
    expect(body.equals(DATA.subarray(100, 200))).toBe(true)
  })

  it('склеює великий діапазон із кількох запитів байт у байт', async () => {
    const { url } = await open()
    const { status, headers, body } = await send(url, { headers: { Range: 'bytes=5-' } })
    expect(status).toBe(206)
    expect(headers['content-range']).toBe(`bytes 5-${DATA.length - 1}/${DATA.length}`)
    expect(body.equals(DATA.subarray(5))).toBe(true)
    expect(seen.map((s) => s.headers.range)).toEqual(['bytes=5-20004', 'bytes=20005-40004', 'bytes=40005-60004'])
  })

  it('без Range повертає 200 і весь файл', async () => {
    const { url } = await open()
    const { status, headers, body } = await send(url)
    expect(status).toBe(200)
    expect(headers['content-range']).toBeUndefined()
    expect(headers['content-length']).toBe(String(DATA.length))
    expect(body.equals(DATA)).toBe(true)
  })

  it('HEAD повертає заголовки без тіла', async () => {
    const { url } = await open()
    const { status, headers, body } = await send(url, { method: 'HEAD', headers: { Range: 'bytes=0-' } })
    expect([status, body.length]).toEqual([206, 0])
    expect(headers['content-length']).toBe(String(DATA.length))
    expect(seen[0]!.method).toBe('HEAD')
  })

  it('чужий токен, невідомий потік, інший Host і метод відхиляє, не звертаючись до YouTube', async () => {
    const { url } = await open()
    const [, token] = new URL(url).pathname.split('/')
    const origin = new URL(url).origin
    const id = url.split('/').at(-1)!
    const fake = `${token![0] === 'a' ? 'b' : 'a'}${token!.slice(1)}`
    expect((await send(`${origin}/${fake}/${id}`)).status).toBe(403)
    expect((await send(`${origin}/short/${id}`)).status).toBe(403)
    expect((await send(`${origin}/`)).status).toBe(403)
    expect((await send(`${origin}/${token}/nope`)).status).toBe(404)
    expect((await send(`${origin}/${token}/?url=${encodeURIComponent(base)}`)).status).toBe(404)
    expect((await send(url, { headers: { Host: 'evil.example' } })).status).toBe(403)
    expect((await send(url, { method: 'POST' })).status).toBe(405)
    expect(seen).toHaveLength(0)
  })

  it('слухає лише 127.0.0.1', async () => {
    const { url } = await open()
    expect(new URL(url).hostname).toBe('127.0.0.1')
  })

  it('передає заголовки yt-dlp, але не Host, Connection чи стиснення', async () => {
    const { url } = await open('/v', { 'User-Agent': 'yt', Referer: 'https://www.youtube.com/', Cookie: 'a=1', Host: 'bad', Connection: 'upgrade', 'Accept-Encoding': 'gzip' })
    await send(url, { headers: { Range: 'bytes=0-9', 'X-Extra': '1' } })
    const { headers } = seen[0]!
    expect(headers).toMatchObject({ 'user-agent': 'yt', referer: 'https://www.youtube.com/', cookie: 'a=1', 'accept-encoding': 'identity', host: new URL(base).host })
    expect(headers.connection).not.toBe('upgrade')
    expect(headers['x-extra']).toBeUndefined()
  })

  it('йде за перенаправленнями, але не безкінечно', async () => {
    handler = (incoming, response) => {
      const n = Number(/\/r(\d+)/.exec(incoming.url!)?.[1] ?? 0)
      if (n) response.writeHead([301, 302, 303, 307, 308][n % 5]!, { Location: n === 1 ? '/v' : `/r${n - 1}` }).end()
      else serve(incoming, response)
    }
    expect((await send((await open('/r5')).url, { headers: { Range: 'bytes=0-9' } })).body.length).toBe(10)
    expect(seen.every((s) => s.headers.range === 'bytes=0-9')).toBe(true)
    expect((await send((await open('/r6')).url)).status).toBe(502)
  })

  it('обриває запит до YouTube, щойно плеєр закрив з’єднання', async () => {
    handler = (_, response) => {
      response.writeHead(206, { 'Content-Range': `bytes 0-19999/${DATA.length}`, 'Content-Length': 20_000 })
      response.write(DATA.subarray(0, 1000))
    }
    const { url } = await open()
    for (let i = 0; i < 12; i++) {
      await new Promise<void>((resolve) => {
        const client = request(url, { agent: false }, (response) => response.once('data', () => (client.destroy(), resolve())))
        client.on('error', () => {})
        client.end()
      })
    }
    await vi.waitFor(() => expect(seen.filter((s) => s.closed)).toHaveLength(12))
    expect(proxy.activeRequests()).toBe(0)
  })

  it('обриває і запит, на який YouTube ще не відповів', async () => {
    handler = () => {}
    const { url } = await open()
    const client = request(url, { agent: false })
    client.on('error', () => {})
    client.end()
    await vi.waitFor(() => expect(seen).toHaveLength(1))
    client.destroy()
    await vi.waitFor(() => expect(proxy.activeRequests()).toBe(0))
  })

  it('звільнений потік більше не відповідає, а його запити обірвано', async () => {
    handler = (_, response) => void response.writeHead(206, { 'Content-Range': `bytes 0-19999/${DATA.length}` }).write(DATA.subarray(0, 10))
    const { id, url } = await open()
    const pending = send(url).catch(() => 'closed')
    await vi.waitFor(() => expect(proxy.activeRequests()).toBe(1))
    proxy.release(id)
    expect(await pending).toBe('closed')
    expect((await send(url)).status).toBe(404)
  })

  it('403 і 410 позначає як протухлу адресу, решту як мережу', async () => {
    for (const [status, failure] of [[403, 'expired'], [410, 'expired'], [500, 'network']] as const) {
      handler = (_, response) => void response.writeHead(status).end()
      const { id, url } = await open()
      expect(proxy.failure(id)).toBeNull()
      expect((await send(url, { headers: { Range: 'bytes=0-' } })).status).toBe(status)
      expect(proxy.failure(id)).toBe(failure)
    }
  })

  it('403 посеред відтворення обриває відповідь, а не видає її за повну', async () => {
    handler = (incoming, response) => (incoming.headers.range === 'bytes=0-19999' ? serve(incoming, response) : void response.writeHead(403).end())
    const { id, url } = await open()
    await expect(send(url, { headers: { Range: 'bytes=0-' } })).rejects.toThrow()
    expect(proxy.failure(id)).toBe('expired')
  })

  it('обрив посеред даних непомітний для плеєра: докачує з того самого байта', async () => {
    let n = 0
    handler = (incoming, response) => {
      if (++n % 2 === 0) return serve(incoming, response)
      const start = Number(/=(\d+)/.exec(incoming.headers.range!)![1])
      response.writeHead(206, { 'Content-Range': `bytes ${start}-${Math.min(start + 19_999, DATA.length - 1)}/${DATA.length}`, 'Content-Length': 20_000 })
      response.write(DATA.subarray(start, start + 777), () => setTimeout(() => response.destroy(), 10))
    }
    const { id, url } = await open()
    const { body } = await send(url, { headers: { Range: 'bytes=0-' } })
    expect(body.equals(DATA)).toBe(true)
    expect(proxy.failure(id)).toBeNull()
  })

  it('постійні обриви не зациклюють проксі', async () => {
    handler = (_, response) => void response.writeHead(206, { 'Content-Range': `bytes 0-19999/${DATA.length}`, 'Content-Length': 20_000 }).flushHeaders()
    const original = handler
    handler = (incoming, response) => (original(incoming, response), setTimeout(() => response.destroy(), 5))
    const { id, url } = await open()
    await expect(send(url, { headers: { Range: 'bytes=0-' } })).rejects.toThrow()
    expect(seen).toHaveLength(3)
    expect(proxy.failure(id)).toBe('network')
  })

  it('закриття обриває все й звільняє порт', async () => {
    handler = () => {}
    const { url } = await open()
    const pending = send(url).catch(() => 'closed')
    await vi.waitFor(() => expect(seen).toHaveLength(1))
    await proxy.close()
    expect(await pending).toBe('closed')
    await expect(send(url)).rejects.toThrow('ECONNREFUSED')
  })
})
