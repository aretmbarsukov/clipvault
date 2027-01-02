import { t } from '@shared/i18n'
import type { AiProblemKind, AiProvider } from '@shared/ai'

export type Http = (url: string, init: RequestInit) => Promise<Response>

export interface Credentials {
  provider: AiProvider
  key: string
  baseUrl: string | null
  models: string[]
}

/** minute: хвилинний ліміт, варто зачекати; format: сервіс не прийняв сам запит. */
export type AiErrorKind = AiProblemKind | 'minute' | 'format'

export class AiError extends Error {
  constructor(
    readonly kind: AiErrorKind,
    message: string,
    /** retryAt: коли є сенс пробувати знову, мс від epoch; waitMs: скільки просить зачекати сервер; perMinute: дозволена частота. */
    readonly limits: { retryAt?: number; waitMs?: number; perMinute?: number } = {}
  ) {
    super(message)
  }

  get retryAt(): number | null {
    return this.limits.retryAt ?? null
  }
}

export interface VisionRequest {
  system: string
  prompt: string
  images: { label: string; data: Buffer }[]
  name: string
  schema: unknown
}

const GEMINI = 'https://generativelanguage.googleapis.com/v1beta'
const OPENROUTER = 'https://openrouter.ai/api/v1'
const MAX_MODELS = 6
const TIMEOUT_MS = 180_000

/** Адреси, які відкриває кнопка «Отримати ключ». Інших renderer відкрити не може. */
export const KEY_PAGES: Record<Exclude<AiProvider, 'custom'>, string> = {
  gemini: 'https://aistudio.google.com/apikey',
  openrouter: 'https://openrouter.ai/settings/keys'
}

const KEY_SHAPES: Record<AiProvider, RegExp> = {
  // Нові ключі AI Studio починаються з «AQ.», старі з «AIza».
  gemini: /^(AIza[\w-]{35}|AQ\.[\w.-]{30,200})$/,
  openrouter: /^sk-or-[\w-]{20,200}$/,
  custom: /^\S{4,500}$/
}
export const looksLikeKey = (provider: AiProvider, text: string): boolean => KEY_SHAPES[provider].test(text.trim())

export function normalizeBaseUrl(input: string): string {
  const url = URL.canParse(input.trim()) ? new URL(input.trim()) : null
  const local = url !== null && /^(localhost|127\.0\.0\.1|\[::1\]|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+)$/.test(url.hostname)
  if (!url || !(url.protocol === 'https:' || (url.protocol === 'http:' && local)) || url.username) {
    throw new Error(t('Потрібна адреса на зразок https://api.example.com/v1'))
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '').replace(/\/chat\/completions$/, '')
}

/** Моделі, які не вміють описувати зображення текстом, хоч і мають flash у назві. */
const NOT_VISION = /image|tts|live|audio|embedding|robotics|transcribe|translate|decision|computer-use|customtools/

/** Від найкращої до запасних. Назв не хардкодимо: нова версія Flash підхопиться сама. */
export function pickModels(names: string[]): string[] {
  const usable = names.filter((name) => name.startsWith('gemini-') && !NOT_VISION.test(name))
  const flash = usable
    .flatMap((name) => {
      const match = /^gemini-(\d+(?:\.\d+)?)-flash(-lite)?(-preview)?$/.exec(name)
      return match ? [{ name, version: Number(match[1]), lite: Boolean(match[2]), preview: Boolean(match[3]) }] : []
    })
    .sort((a, b) => Number(a.lite) - Number(b.lite) || b.version - a.version || Number(a.preview) - Number(b.preview))
  // Lite слабша, зато має найбільший безкоштовний ліміт: одне місце завжди лишаємо їй.
  const lite = flash.find((m) => m.lite)
  const main = flash.filter((m) => !m.lite).slice(0, MAX_MODELS - (lite ? 1 : 0))
  const chosen = [...main, ...(lite ? [lite] : [])].map((m) => m.name)
  return chosen.length ? chosen : usable.slice(0, MAX_MODELS)
}

const headersFor = ({ provider, key }: Pick<Credentials, 'provider' | 'key'>): Record<string, string> =>
  provider === 'gemini' ? { 'x-goog-api-key': key } : { Authorization: `Bearer ${key}` }

type Json = Record<string, any>

async function call(http: Http, credentials: Omit<Credentials, 'models'>, url: string, init: RequestInit, signal?: AbortSignal): Promise<Json> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  let response: Response
  let body: string
  try {
    response = await http(url, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout, headers: { ...headersFor(credentials), 'Content-Type': 'application/json' } })
    body = await response.text()
  } catch (error) {
    signal?.throwIfAborted()
    if (timeout.aborted) throw new AiError('busy', t('Сервіс ШІ не відповів вчасно'))
    throw new AiError('network', t('Немає зв’язку із сервісом ШІ. Перевірте інтернет'))
  }
  let data: Json = {}
  try {
    data = JSON.parse(body) as Json
  } catch {
    if (response.ok) throw new AiError('busy', t('Сервіс ШІ відповів незрозуміло'))
  }
  if (!response.ok) throw explain(response, data, credentials.key)
  return data
}

function explain(response: Response, data: Json, key: string): AiError {
  const error = (Array.isArray(data) ? data[0]?.error : data.error) as Json | string | undefined
  const raw = typeof error === 'string' ? error : String(error?.message ?? '')
  const detail = raw.replaceAll(key, '***').replace(/\s+/g, ' ').slice(0, 200)
  const details = (typeof error === 'object' && Array.isArray(error.details) ? error.details : []) as Json[]
  const { status } = response
  const tell = (text: string): string => `${text} (${status}${detail ? `: ${detail}` : ''})`

  if (/location is not supported/i.test(raw)) return new AiError('region', t('Google не дає безкоштовний доступ із вашої країни або через цей VPN'))
  if (status === 401 || status === 403 || details.some((d) => d.reason === 'API_KEY_INVALID')) {
    return new AiError('key', tell(t('Сервіс не прийняв ключ. Створіть новий і вставте його ще раз')))
  }
  if (status === 402) return new AiError('quota', tell(t('На рахунку сервісу ШІ закінчилися кошти')))
  if (status === 404) return new AiError('model', tell(t('Ця модель більше недоступна')))
  if (status === 429) {
    const violations = details.flatMap((d) => (Array.isArray(d.violations) ? (d.violations as Json[]) : []))
    const perMinute = Number(violations.find((v) => /PerMinute/i.test(String(v.quotaId)))?.quotaValue) || undefined
    if (violations.some((v) => String(v.quotaValue) === '0') || /limit: 0\b/.test(raw)) return new AiError('model', tell(t('Ця модель більше недоступна')))
    const header = response.headers.get('retry-after') ?? ''
    const seconds = Number(header) || (Date.parse(header) - Date.now()) / 1000 || parseFloat(String(details.find((d) => d.retryDelay)?.retryDelay ?? '')) || null
    // На добовому ліміті Google теж радить «зачекати 34 с», тому дивимось на назву квоти.
    const daily = violations.some((v) => /PerDay/i.test(String(v.quotaId))) || /per[- ]day|daily/i.test(raw) || (seconds ?? 0) > 900
    return new AiError(daily ? 'quota' : 'minute', tell(t('Ліміт запитів')), daily ? {} : { waitMs: (seconds ?? 0) * 1000, perMinute })
  }
  if (status >= 500) return new AiError('busy', tell(t('Сервіс ШІ перевантажений')))
  return new AiError('format', tell(t('Сервіс ШІ не прийняв запит')))
}

/** Перевіряє ключ і повертає придатні моделі за пріоритетом. */
export async function listModels(http: Http, credentials: Omit<Credentials, 'models'>, signal?: AbortSignal): Promise<string[]> {
  const get = (url: string): Promise<Json> => call(http, credentials, url, { method: 'GET' }, signal)
  if (credentials.provider === 'gemini') {
    const { models = [] } = (await get(`${GEMINI}/models?pageSize=1000`)) as { models?: Json[] }
    return pickModels(models.filter((m) => (m.supportedGenerationMethods as string[] | undefined)?.includes('generateContent')).map((m) => String(m.name).replace(/^models\//, '')))
  }
  if (credentials.provider === 'openrouter') {
    // Перелік моделей там відкритий усім, тому сам ключ перевіряємо окремо.
    await get(`${OPENROUTER}/key`)
    const { data = [] } = (await get(`${OPENROUTER}/models`)) as { data?: Json[] }
    const rank = (id: string): number => [/gemini/, /gemma/, /qwen/, /llama|mistral|pixtral/].findIndex((p) => p.test(id)) + 1 || 9
    return data
      .filter((m) => (m.architecture?.input_modalities as string[] | undefined)?.includes('image') && Number(m.pricing?.prompt) === 0 && Number(m.pricing?.completion) === 0)
      .map((m) => String(m.id))
      .sort((a, b) => rank(a) - rank(b))
      .slice(0, MAX_MODELS)
  }
  const { data = [] } = (await get(`${credentials.baseUrl}/models`)) as { data?: Json[] }
  const ids = data.map((m) => String(m.id))
  const vision = ids.filter((id) => /vision|vl\b|gemini|gpt-(4o|5)|claude|llava|pixtral|gemma/i.test(id))
  return (vision.length ? vision : ids).slice(0, 3)
}

/** Чим вищий рівень, тим простіший запит: не кожна модель приймає схему чи рівень міркувань. */
export const LAST_LEVEL = 2

export async function askModel(http: Http, credentials: Credentials, model: string, request: VisionRequest, level: number, signal: AbortSignal): Promise<string> {
  const schemaText = level === 0 ? '' : `\n\nReturn ONLY valid JSON matching this JSON Schema:\n${JSON.stringify(request.schema)}`
  const prompt = request.prompt + schemaText
  if (credentials.provider === 'gemini') {
    const data = await call(http, credentials, `${GEMINI}/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: request.system }] },
        contents: [
          {
            role: 'user',
            parts: [{ text: prompt }, ...request.images.flatMap(({ label, data }) => [{ text: label }, { inlineData: { mimeType: 'image/jpeg', data: data.toString('base64') } }])]
          }
        ],
        generationConfig: {
          ...(level < 2 ? { responseMimeType: 'application/json' } : {}),
          ...(level === 0 ? { responseJsonSchema: request.schema, thinkingConfig: { thinkingLevel: 'LOW' }, mediaResolution: 'MEDIA_RESOLUTION_HIGH' } : {})
        }
      })
    }, signal)
    const parts = (data.candidates?.[0]?.content?.parts ?? []) as Json[]
    return parts.filter((p) => !p.thought).map((p) => String(p.text ?? '')).join('')
  }
  const data = await call(http, credentials, `${credentials.provider === 'openrouter' ? OPENROUTER : credentials.baseUrl}/chat/completions`, {
    method: 'POST',
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: request.system },
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            ...request.images.flatMap(({ label, data }) => [{ type: 'text', text: label }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${data.toString('base64')}` } }])
          ]
        }
      ],
      ...(level === 0 ? { response_format: { type: 'json_schema', json_schema: { name: request.name, strict: true, schema: request.schema } } } : {}),
      ...(level === 1 ? { response_format: { type: 'json_object' } } : {})
    })
  }, signal)
  // OpenRouter повертає помилку моделі зі статусом 200.
  if (data.error) throw new AiError('busy', t('Сервіс ШІ перевантажений'))
  return String(data.choices?.[0]?.message?.content ?? '')
}
