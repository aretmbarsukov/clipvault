import { randomBytes, timingSafeEqual } from 'node:crypto'
import { Agent as HttpAgent, createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import type { StreamFailure } from '@shared/types'

export interface Upstream {
  url: string
  headers: Record<string, string>
  contentType: string
}

interface Stream extends Upstream {
  failure: StreamFailure | null
  requests: Set<AbortController>
}

interface Options {
  log: (text: string) => void
  /** Адреса системного HTTP-проксі для цього URL або null. Підпис YouTube прив'язаний до IP, тому маршрут має збігатися з yt-dlp. */
  systemProxy?: (url: string) => Promise<string | null>
  /** Один запит до YouTube не більший за це: довші він помітно сповільнює. */
  chunkBytes?: number
}

const MAX_REDIRECTS = 5
/** Стільки обривів поспіль без жодного нового байта вважаємо справжньою помилкою. */
const MAX_FAILURES = 3
const HEADERS_TIMEOUT_MS = 20_000
/** Ці заголовки належать з'єднанню, а не потоку. */
const HOP_HEADERS = new Set(['host', 'connection', 'accept-encoding', 'range', 'content-length', 'transfer-encoding', 'keep-alive', 'proxy-connection'])

/**
 * Локальний сервер між плеєром і YouTube. Renderer бачить лише випадковий номер потоку:
 * попросити через нього довільну адресу неможливо.
 */
export class StreamProxy {
  private readonly token = randomBytes(24)
  private readonly streams = new Map<string, Stream>()
  private readonly agents = new Map<string, HttpAgent | HttpsAgent>()
  private server: Server | null = null
  private starting: Promise<number> | null = null
  private port = 0

  constructor(private readonly options: Options) {}

  private start(): Promise<number> {
    this.starting ??= new Promise((resolve, reject) => {
      const server = createServer((request, response) => void this.handle(request, response))
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        this.port = (server.address() as AddressInfo).port
        resolve(this.port)
      })
      this.server = server
    })
    return this.starting
  }

  async register(upstream: Upstream): Promise<{ id: string; url: string }> {
    const port = await this.start()
    const id = randomBytes(12).toString('hex')
    this.streams.set(id, { ...upstream, failure: null, requests: new Set() })
    return { id, url: `http://127.0.0.1:${port}/${this.token.toString('hex')}/${id}` }
  }

  failure(id: string): StreamFailure | null {
    return this.streams.get(id)?.failure ?? null
  }

  release(id: string): void {
    const stream = this.streams.get(id)
    this.streams.delete(id)
    stream?.requests.forEach((controller) => controller.abort())
  }

  /** Скільки запитів до YouTube триває просто зараз. */
  activeRequests(): number {
    return [...this.streams.values()].reduce((sum, s) => sum + s.requests.size, 0)
  }

  async close(): Promise<void> {
    for (const id of [...this.streams.keys()]) this.release(id)
    this.agents.forEach((agent) => agent.destroy())
    this.agents.clear()
    const { server } = this
    this.server = null
    this.starting = null
    if (!server) return
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }

  private authorize(request: IncomingMessage): Stream | 403 | 404 {
    const [, token = '', id = ''] = (request.url ?? '').split('/')
    const given = Buffer.from(token, 'hex')
    // Перевірка Host не дає сторонньому сайту дістатися сервера через підміну DNS.
    if (request.headers.host !== `127.0.0.1:${this.port}` || given.length !== this.token.length || !timingSafeEqual(given, this.token)) return 403
    return this.streams.get(id) ?? 404
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.on('error', () => {})
    const reply = (status: number, headers: Record<string, string> = {}): void => void response.writeHead(status, headers).end()
    if (request.method !== 'GET' && request.method !== 'HEAD') return reply(405, { Allow: 'GET, HEAD' })
    const stream = this.authorize(request)
    if (typeof stream === 'number') return reply(stream)

    const controller = new AbortController()
    stream.requests.add(controller)
    // Саме close відповіді означає, що плеєр пішов: close запиту Node надсилає одразу після його читання.
    response.once('close', () => {
      controller.abort()
      stream.requests.delete(controller)
    })
    try {
      if (request.method === 'HEAD') await this.head(stream, request.headers.range, response, controller.signal)
      else await this.stream(stream, request.headers.range, response, controller.signal)
    } catch (error) {
      if (!controller.signal.aborted) this.fail(stream, null, (error as Error).message)
      if (response.headersSent) response.destroy()
      else reply(502)
    }
  }

  private fail(stream: Stream, status: number | null, detail = ''): void {
    stream.failure = status === 401 || status === 403 || status === 410 ? 'expired' : 'network'
    this.options.log(`${status ?? ''} ${detail}`.trim())
  }

  private async head(stream: Stream, range: string | undefined, response: ServerResponse, signal: AbortSignal): Promise<void> {
    const upstream = await this.fetch(stream, 'HEAD', range, signal)
    upstream.resume()
    const status = upstream.statusCode ?? 502
    if (status >= 400) this.fail(stream, status)
    response.writeHead(status, this.responseHeaders(stream, upstream)).end()
  }

  private responseHeaders(stream: Stream, upstream: IncomingMessage): Record<string, string> {
    const { 'content-length': length, 'content-range': range, 'content-type': type } = upstream.headers
    return {
      // YouTube інколи віддає application/octet-stream, тоді вірним є тип із даних yt-dlp.
      'Content-Type': type && /^(video|audio)\//.test(type) ? type : stream.contentType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      ...(length ? { 'Content-Length': length } : {}),
      ...(range ? { 'Content-Range': range } : {})
    }
  }

  /** Плеєр отримує один неперервний діапазон, а від YouTube ми беремо його частинами. */
  private async stream(stream: Stream, range: string | undefined, response: ServerResponse, signal: AbortSignal): Promise<void> {
    const wanted = /^bytes=(\d+)-(\d*)$/.exec(range ?? 'bytes=0-')
    // Незвичні діапазони, наприклад «останні N байтів», передаємо як є.
    const start = wanted ? Number(wanted[1]) : 0
    const end = wanted?.[2] ? Number(wanted[2]) : Infinity
    const part = (from: number): string => `bytes=${from}-${Math.min(end, from + (this.options.chunkBytes ?? 10 * 1024 * 1024) - 1)}`

    let upstream = await this.fetch(stream, 'GET', wanted ? part(start) : range, signal)
    const status = upstream.statusCode ?? 502
    const bounds = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(upstream.headers['content-range'] ?? '')
    if (status !== 206 || !wanted || !bounds) {
      if (status >= 400 && status !== 416) this.fail(stream, status)
      response.writeHead(status, this.responseHeaders(stream, upstream))
      for await (const chunk of upstream) if (!response.write(chunk)) await once(response, 'drain', { signal })
      return void response.end()
    }

    const total = Number(bounds[3])
    const last = Math.min(end, total - 1)
    const { 'Content-Range': _, ...headers } = this.responseHeaders(stream, upstream)
    response.writeHead(range ? 206 : 200, {
      ...headers,
      'Content-Length': String(last - start + 1),
      ...(range ? { 'Content-Range': `bytes ${start}-${last}/${total}` } : {})
    })
    let position = start
    let failures = 0
    for (;;) {
      const before = position
      try {
        for await (const chunk of upstream as AsyncIterable<Buffer>) {
          position += chunk.length
          if (!response.write(chunk)) await once(response, 'drain', { signal })
        }
      } catch (error) {
        // Поки плеєр стоїть із повним буфером, YouTube закриває з'єднання. Продовжуємо з того самого байта.
        failures = position > before ? 0 : failures + 1
        if (signal.aborted || failures >= MAX_FAILURES) throw error
      }
      if (position > last) break
      upstream = await this.fetch(stream, 'GET', part(position), signal)
      const next = /^bytes (\d+)-/.exec(upstream.headers['content-range'] ?? '')
      if (upstream.statusCode !== 206 || Number(next?.[1]) !== position) {
        upstream.destroy()
        this.fail(stream, upstream.statusCode ?? null)
        return void response.destroy()
      }
    }
    response.end()
  }

  private async agentFor(url: URL): Promise<HttpAgent | HttpsAgent> {
    const proxy = (await this.options.systemProxy?.(url.href).catch(() => null)) ?? null
    const key = `${url.protocol}${proxy ?? ''}`
    const existing = this.agents.get(key)
    if (existing) return existing
    const options = { keepAlive: true, ...(proxy ? { proxyEnv: { http_proxy: proxy, https_proxy: proxy } } : {}) }
    const agent = url.protocol === 'https:' ? new HttpsAgent(options) : new HttpAgent(options)
    this.agents.set(key, agent)
    return agent
  }

  private async fetch(stream: Stream, method: 'GET' | 'HEAD', range: string | undefined, signal: AbortSignal): Promise<IncomingMessage> {
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(stream.headers)) if (!HOP_HEADERS.has(name.toLowerCase())) headers[name] = value
    // Зі стисненням байтові діапазони не збігалися б із файлом.
    headers['Accept-Encoding'] = 'identity'
    if (range) headers.Range = range

    let url = new URL(stream.url)
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const response = await this.send(url, method, headers, signal)
      const { location } = response.headers
      if (![301, 302, 303, 307, 308].includes(response.statusCode ?? 0) || !location) return response
      response.resume()
      const next = new URL(location, url)
      if (next.protocol !== 'https:' && next.protocol !== 'http:') throw new Error('Unsupported redirect')
      // Cookies належать початковому сайту й не мають потрапити на інший.
      if (next.hostname !== url.hostname) delete headers.Cookie
      url = next
    }
    throw new Error('Too many redirects')
  }

  private async send(url: URL, method: string, headers: Record<string, string>, signal: AbortSignal): Promise<IncomingMessage> {
    const agent = await this.agentFor(url)
    // Адресу підписано для конкретного IP, тож тримаємося тієї самої версії протоколу.
    const ip = url.searchParams.get('ip')
    const family = ip ? (ip.includes(':') ? 6 : 4) : undefined
    return new Promise((resolve, reject) => {
      const send = url.protocol === 'https:' ? httpsRequest : httpRequest
      const request = send(url, { method, headers, agent, signal, family }, (response) => {
        request.setTimeout(0)
        resolve(response)
      })
      // Тайм-аут лише до заголовків: далі пауза означає, що плеєр просто набрав буфер.
      request.setTimeout(HEADERS_TIMEOUT_MS, () => request.destroy(new Error('Timeout')))
      request.once('error', reject)
      request.end()
    })
  }
}
