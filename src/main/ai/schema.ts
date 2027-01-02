import { z } from 'zod'
import { ANGLES, SHOT_TYPES, type Car, type PhotoMatch, type Verdict } from '@shared/ai'
import { resolveKey } from '@shared/ai-filter'

/** Відповідям моделі не довіряємо: усе проходить ремонт JSON і перевірку полів. */

export const slug = (text: string): string =>
  text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).join('_').slice(0, 60)

const text = (max: number) => z.preprocess((v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : ''), z.string())
const flag = (fallback: boolean) => z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean()).catch(fallback)
const id = z.preprocess((v) => (typeof v === 'string' ? Number(/\d+/.exec(v)?.[0] ?? NaN) : v), z.number().int().positive())
const score = (low: number, high: number, fallback: number) => z.coerce.number().transform((n) => Math.min(high, Math.max(low, n))).catch(fallback)

const primaryCar = z
  .object({
    clusterKey: text(80),
    label: text(60),
    makeModelGuess: text(60),
    color: text(30),
    // Деякі моделі відповідають у відсотках.
    confidence: z.coerce.number().transform((n) => Math.min(1, Math.max(0, n > 1 ? n / 100 : n))).catch(0.5)
  })
  .transform((car) => ({ ...car, clusterKey: slug(car.clusterKey) || slug(`${car.makeModelGuess} ${car.color}`), label: car.label || car.makeModelGuess }))
  .refine((car) => car.clusterKey !== '')

const verdict = z
  .object({
    shotId: id,
    hasCar: z.boolean(),
    isTalkingOrVlog: flag(false),
    peopleVisible: flag(false),
    carCount: score(0, 99, 1),
    primaryCar: primaryCar.nullable().catch(null),
    allVisibleCars: z.array(text(60)).catch([]),
    shotType: z.enum(SHOT_TYPES).catch('other'),
    angle: z.enum(ANGLES).catch('mixed'),
    hypeScore: score(1, 10, 5),
    qualityOk: flag(true),
    shortNote: text(80)
  })
  .transform(({ shotId, ...v }): { shotId: number; verdict: Verdict } => ({
    shotId,
    verdict: {
      ...v,
      hypeScore: Math.round(v.hypeScore),
      carCount: v.hasCar ? Math.max(1, Math.round(v.carCount)) : 0,
      primaryCar: v.hasCar ? v.primaryCar : null,
      allVisibleCars: v.allVisibleCars.filter(Boolean).slice(0, 8),
      isTalkingOrVlog: v.isTalkingOrVlog || v.shotType === 'talking_vlog'
    }
  }))

const listOf = (data: unknown, key: string): unknown[] | null => {
  const value = Array.isArray(data) ? data : (data as Record<string, unknown> | null)?.[key]
  return Array.isArray(value) ? value : null
}

/** Розбирає JSON навіть з огорожею, балачками навколо, зайвими комами чи обірваним кінцем. */
export function repairJson(source: string): unknown {
  const start = source.search(/[[{]/)
  if (start < 0) return null
  let out = ''
  const stack: string[] = []
  let quoted = false
  /** Довжина тексту й відкриті дужки після останнього цілого об'єкта чи масиву. */
  let safe: { length: number; stack: string[] } | null = null
  for (let i = start; i < source.length; i++) {
    const char = source[i]!
    if (quoted) {
      out += char
      if (char === '\\') out += source[++i] ?? ''
      else if (char === '"') quoted = false
      continue
    }
    if (char === '"') quoted = true
    if (char === '{' || char === '[') stack.push(char === '{' ? '}' : ']')
    if (char === '}' || char === ']') {
      if (stack.pop() !== char) break
      out = out.replace(/,\s*$/, '')
      safe = { length: out.length + 1, stack: [...stack] }
    }
    out += char
    if (!stack.length) break
  }
  const closed = safe ? out.slice(0, safe.length) + safe.stack.reverse().join('') : out
  try {
    return JSON.parse(closed) as unknown
  } catch {
    return null
  }
}

/** Лише ті кадри, про які питали. Зіпсований елемент не псує сусідніх. */
export function parseVerdicts(response: string, expected: number[]): Map<number, Verdict> {
  const found = new Map<number, Verdict>()
  for (const item of listOf(repairJson(response), 'shots') ?? []) {
    const parsed = verdict.safeParse(item)
    if (parsed.success && expected.includes(parsed.data.shotId)) found.set(parsed.data.shotId, parsed.data.verdict)
  }
  return found
}

export interface Merge {
  to: string
  from: string[]
  label?: string
  model?: string
}

const merge = z.object({ to: z.string().transform(slug), from: z.array(z.string().transform(slug)), label: text(60), model: text(60) })

/** null, якщо відповідь не вдалося прочитати взагалі. */
export function parseMerges(response: string): Merge[] | null {
  return listOf(repairJson(response), 'merges')?.flatMap((item) => {
    const parsed = merge.safeParse(item)
    return parsed.success ? [parsed.data] : []
  }) ?? null
}

export function applyMerges(cars: Car[], aliases: Record<string, string>, merges: Merge[]): { cars: Car[]; aliases: Record<string, string> } {
  const next = { ...aliases }
  let list = [...cars]
  for (const { to: target, from, label, model } of merges) {
    const to = resolveKey(next, target)
    if (!list.some((c) => c.key === to)) continue
    for (const name of from) {
      const key = resolveKey(next, name)
      if (key === to || !list.some((c) => c.key === key)) continue
      next[key] = to
      list = list.filter((c) => c.key !== key)
    }
    list = list.map((c) => (c.key === to ? { ...c, label: label || c.label, model: model || c.model } : c))
  }
  return { cars: list, aliases: next }
}

const photoMatch = z.object({ clusterKey: z.string().nullable().catch(null), shotIds: z.array(id.nullable().catch(null)).catch([]), note: text(120) })

export function parsePhotoMatch(response: string, keys: string[], shotIds: number[]): PhotoMatch | null {
  const parsed = photoMatch.safeParse(repairJson(response))
  if (!parsed.success) return null
  const key = slug(parsed.data.clusterKey ?? '')
  return {
    key: keys.includes(key) ? key : null,
    shotIds: parsed.data.shotIds.filter((n) => n !== null && shotIds.includes(n)) as number[],
    note: parsed.data.note
  }
}

/** JSON Schema для моделі. Поля ті самі, що й у перевірці вище. */
const obj = (properties: Record<string, unknown>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false })
const S = { type: 'string' }
const B = { type: 'boolean' }

export const VERDICT_SCHEMA = obj({
  shots: {
    type: 'array',
    items: obj({
      shotId: { type: 'integer' },
      hasCar: B,
      isTalkingOrVlog: B,
      peopleVisible: B,
      carCount: { type: 'integer' },
      primaryCar: { anyOf: [obj({ clusterKey: S, label: S, makeModelGuess: S, color: S, confidence: { type: 'number' } }), { type: 'null' }] },
      allVisibleCars: { type: 'array', items: S },
      shotType: { type: 'string', enum: SHOT_TYPES },
      angle: { type: 'string', enum: ANGLES },
      hypeScore: { type: 'integer' },
      qualityOk: B,
      shortNote: S
    })
  }
})
export const MERGE_SCHEMA = obj({ merges: { type: 'array', items: obj({ to: S, from: { type: 'array', items: S }, label: S, model: S }) } })
export const PHOTO_SCHEMA = obj({ clusterKey: { type: ['string', 'null'] }, shotIds: { type: 'array', items: { type: 'integer' } }, note: S })
