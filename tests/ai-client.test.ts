import { describe, expect, it } from 'vitest'
import { AiClient, type VisionRequest } from '../src/main/ai/client'
import { AiError, listModels, looksLikeKey, normalizeBaseUrl, pickModels, type Credentials } from '../src/main/ai/providers'

const KEY = 'AQ.Ab8RN6KtestKeytestKeytestKeytestKeytestKeytestKey12'
const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(body), { status, headers })
const answer = (text: string): Response => json({ candidates: [{ content: { parts: [{ text: 'думки', thought: true }, { text }] }, finishReason: 'STOP' }] })
const limit = (quotaId: string, over: { value?: string; delay?: string } = {}): Response =>
  json({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota', details: [
    { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId, quotaValue: over.value ?? '5' }] },
    { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: over.delay ?? '34s' }
  ] } }, 429)
const DAY = 'GenerateRequestsPerDayPerProjectPerModel-FreeTier'
const MINUTE = 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier'

const REQUEST: VisionRequest = { system: 'sys', prompt: 'опиши', images: [{ label: 'sheet', data: Buffer.from('jpeg') }], name: 'shots', schema: { type: 'object' } }

interface Sent { url: string; headers: Record<string, string>; body: Record<string, any> }
/** Справжній клієнт поверх підставленого HTTP: відповіді йдуть по черзі, час віртуальний. */
function setup(replies: ((sent: Sent) => Response | Error)[], credentials: Partial<Credentials> = {}) {
  const sent: Sent[] = []
  const waits: number[] = []
  const logs: string[] = []
  let now = Date.parse('2027-01-02T12:00:00Z')
  const client = new AiClient({
    http: async (url, init) => {
      const item = { url, headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : {} }
      sent.push(item)
      const reply = replies[Math.min(sent.length, replies.length) - 1]!(item)
      if (reply instanceof Error) throw reply
      return reply
    },
    now: () => now,
    sleep: async (ms) => { waits.push(ms); now += ms },
    log: (text) => logs.push(text),
    onWait: () => {}
  })
  const account: Credentials = { provider: 'gemini', key: KEY, baseUrl: null, models: ['gemini-3.8-flash', 'gemini-3.5-flash-lite'], ...credentials }
  const ask = (signal = new AbortController().signal) => client.ask(account, REQUEST, signal)
  return { ask, sent, waits, logs, client, account }
}
const failure = async (promise: Promise<unknown>): Promise<AiError> => promise.then(() => { throw new Error('мала бути помилка') }, (e: unknown) => e as AiError)

describe('вибір моделі', () => {
  const names = ['gemini-3.5-flash-lite', 'gemini-2.5-flash', 'gemini-3.8-flash', 'gemini-3.8-flash-tts', 'gemini-3.1-flash-image-preview', 'gemini-3.6-flash', 'gemini-3-flash-preview', 'gemini-4-neon', 'gemini-3.1-flash-live-preview', 'gemini-embedding-2', 'gemini-3.1-pro-preview']
  it('спершу найновіша Flash, далі старші, наприкінці Lite з великим лімітом', () => {
    expect(pickModels(names)).toEqual(['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3-flash-preview', 'gemini-2.5-flash', 'gemini-3.5-flash-lite'])
  })
  it('майбутні версії підхоплює без змін у коді', () => expect(pickModels(['gemini-3.8-flash', 'gemini-5-flash', 'gemini-10.1-flash'])[0]).toBe('gemini-10.1-flash'))
  it('якщо Flash немає, бере інші текстові моделі Gemini', () => expect(pickModels(['gemini-4-hydrogen', 'gemini-embedding-2', 'veo-3'])).toEqual(['gemini-4-hydrogen']))
})

describe('перелік моделей', () => {
  const cred = { provider: 'gemini' as const, key: KEY, baseUrl: null }
  it('один запит, ключ лише в заголовку', async () => {
    const sent: { url: string; headers: any }[] = []
    const models = await listModels(async (url, init) => {
      sent.push({ url, headers: init.headers })
      return json({ models: [{ name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }, { name: 'models/gemini-9-flash', supportedGenerationMethods: ['bidiGenerateContent'] }] })
    }, cred)
    expect(models).toEqual(['gemini-3.8-flash'])
    expect(sent).toHaveLength(1)
    expect(sent[0]!.url).not.toContain(KEY)
    expect(sent[0]!.headers['x-goog-api-key']).toBe(KEY)
  })
  it.each([[400, { error: { message: 'API key not valid', details: [{ reason: 'API_KEY_INVALID' }] } }], [401, { error: { message: 'API key not valid' } }], [403, { error: { message: 'denied' } }]])('невірний ключ (%i) пояснюється', async (status, body) => {
    expect((await failure(listModels(async () => json(body, status), cred))).kind).toBe('key')
  })
  it('OpenRouter: лише безкоштовні моделі, які бачать зображення', async () => {
    const urls: string[] = []
    const models = await listModels(async (url) => {
      urls.push(url)
      return url.endsWith('/key') ? json({ data: {} }) : json({ data: [
        { id: 'a/text:free', architecture: { input_modalities: ['text'] }, pricing: { prompt: '0', completion: '0' } },
        { id: 'qwen/vl:free', architecture: { input_modalities: ['text', 'image'] }, pricing: { prompt: '0', completion: '0' } },
        { id: 'google/gemma-4:free', architecture: { input_modalities: ['image', 'text'] }, pricing: { prompt: '0', completion: '0' } },
        { id: 'openai/paid', architecture: { input_modalities: ['image'] }, pricing: { prompt: '0.01', completion: '0.01' } }
      ] })
    }, { provider: 'openrouter', key: 'sk-or-v1-x', baseUrl: null })
    expect(urls[0]).toBe('https://openrouter.ai/api/v1/key')
    expect(models).toEqual(['google/gemma-4:free', 'qwen/vl:free'])
  })
})

describe('ключ і адреса', () => {
  it.each([[KEY, true], [`AIza${'x'.repeat(35)}`, true], [`  AIza${'x'.repeat(35)}\n`, true], ['https://youtu.be/dQw4w9WgXcQ', false], ['AQ.', false], ['', false]])('%s', (text, expected) => expect(looksLikeKey('gemini', text)).toBe(expected))
  it('адреса свого сервісу: лише https або локальна', () => {
    expect(normalizeBaseUrl('https://api.example.com/v1/chat/completions/')).toBe('https://api.example.com/v1')
    expect(normalizeBaseUrl('http://localhost:1234/v1/')).toBe('http://localhost:1234/v1')
    for (const bad of ['http://api.example.com/v1', 'file:///etc', 'ftp://x', 'щось']) expect(() => normalizeBaseUrl(bad)).toThrow()
  })
})

describe('запит до моделі', () => {
  it('надсилає зображення й схему, повертає текст без думок', async () => {
    const { ask, sent } = setup([() => answer('{"ok":1}')])
    expect(await ask()).toMatchObject({ text: '{"ok":1}', model: 'gemini-3.8-flash' })
    expect(sent[0]!.url).toContain('/models/gemini-3.8-flash:generateContent')
    expect(JSON.stringify(sent[0]!.body)).toContain(Buffer.from('jpeg').toString('base64'))
    expect(sent[0]!.body.generationConfig.responseJsonSchema).toEqual({ type: 'object' })
  })

  it('OpenAI-сумісний сервіс отримує свій формат', async () => {
    const { ask, sent } = setup([() => json({ choices: [{ message: { content: 'так' } }] })], { provider: 'custom', baseUrl: 'https://ai.example.com/v1', models: ['m'] })
    expect((await ask()).text).toBe('так')
    expect(sent[0]!.url).toBe('https://ai.example.com/v1/chat/completions')
    expect(sent[0]!.headers.Authorization).toBe(`Bearer ${KEY}`)
    expect(sent[0]!.body.messages[1].content[2].image_url.url).toMatch(/^data:image\/jpeg;base64,/)
  })

  it('хвилинний ліміт: чекає стільки, скільки просить сервер, і продовжує тією ж моделлю', async () => {
    const { ask, sent, waits } = setup([() => limit(MINUTE), () => answer('ok')])
    expect((await ask()).model).toBe('gemini-3.8-flash')
    expect(sent).toHaveLength(2)
    expect(waits.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(34_000)
  })

  it('заголовок Retry-After теж враховується', async () => {
    const { ask, waits } = setup([() => json({ error: { message: 'slow down' } }, 429, { 'Retry-After': '20' }), () => json({ choices: [{ message: { content: 'ok' } }] })], { provider: 'custom', baseUrl: 'https://x.io/v1', models: ['m'] })
    await ask()
    expect(waits.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(20_000)
  })

  it('добовий ліміт: одразу наступна модель, і до вичерпаної більше не звертається', async () => {
    const { ask, sent, waits } = setup([(s) => (s.url.includes('3.8') ? limit(DAY) : answer('ok'))])
    expect((await ask()).model).toBe('gemini-3.5-flash-lite')
    expect((await ask()).model).toBe('gemini-3.5-flash-lite')
    expect(sent.map((s) => s.url.includes('3.8'))).toEqual([true, false, false])
    expect(waits.every((ms) => ms < 34_000)).toBe(true)
  })

  it('коли вичерпано все, каже про ліміт і час відновлення', async () => {
    const { ask, sent } = setup([() => limit(DAY)])
    const error = await failure(ask())
    expect(error.kind).toBe('quota')
    // Опівночі в Каліфорнії взимку 08:00 UTC.
    expect(new Date(error.retryAt!).toISOString()).toBe('2027-01-03T08:00:00.000Z')
    expect(sent).toHaveLength(2)
  })

  it('503: відступає дедалі довше, потім пробує іншу модель', async () => {
    const { ask, waits } = setup([(s) => (s.url.includes('3.8') ? json({ error: { message: 'overloaded' } }, 503) : answer('ok'))])
    expect((await ask()).model).toBe('gemini-3.5-flash-lite')
    const pauses = waits.filter((ms) => ms > 0)
    expect(pauses.length).toBeGreaterThanOrEqual(3)
    expect(pauses[2]!).toBeGreaterThan(pauses[0]!)
  })

  it('зникла модель (404) замінюється наступною', async () => {
    const { ask } = setup([(s) => (s.url.includes('3.8') ? json({ error: { message: 'not found' } }, 404) : answer('ok'))])
    expect((await ask()).model).toBe('gemini-3.5-flash-lite')
  })

  it('якщо модель не приймає схему, повторює простішим запитом', async () => {
    const { ask, sent } = setup([(s) => (s.body.generationConfig?.responseJsonSchema ? json({ error: { message: 'Unknown name' } }, 400) : answer('ok'))])
    expect((await ask()).model).toBe('gemini-3.8-flash')
    expect(sent).toHaveLength(2)
    await ask()
    expect(sent).toHaveLength(3)
  })

  it.each([['key', () => json({ error: { message: 'API key not valid', details: [{ reason: 'API_KEY_INVALID' }] } }, 400)], ['region', () => json({ error: { message: 'User location is not supported for the API use.', status: 'FAILED_PRECONDITION' } }, 400)]] as const)('%s: не повторює марно', async (kind, reply) => {
    const { ask, sent } = setup([reply])
    expect((await failure(ask())).kind).toBe(kind)
    expect(sent).toHaveLength(1)
  })

  it('мережа зникла: кілька спроб і зрозуміла помилка', async () => {
    const { ask, sent } = setup([() => new TypeError('net::ERR_INTERNET_DISCONNECTED')])
    expect((await failure(ask())).kind).toBe('network')
    expect(sent.length).toBeGreaterThan(1)
  })

  it('ключ не потрапляє ні в лог, ні в текст помилки', async () => {
    const { ask, logs } = setup([() => json({ error: { message: `bad key ${KEY}` } }, 403)])
    const error = await failure(ask())
    expect(`${error.message}${logs.join()}`).not.toContain(KEY)
    expect(logs.length).toBeGreaterThan(0)
  })

  it('зупинка під час паузи перериває очікування', async () => {
    const controller = new AbortController()
    const client = new AiClient({ http: async () => limit(MINUTE), log: () => {}, onWait: (until) => until && controller.abort() })
    await expect(client.ask({ provider: 'gemini', key: KEY, baseUrl: null, models: ['gemini-3.8-flash'] }, REQUEST, controller.signal)).rejects.toThrow()
  }, 2000)
})
