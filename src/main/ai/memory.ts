import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { ANGLES, MAX_EXAMPLES, MAX_RULE_LENGTH, MAX_RULES, REASONS, SHOT_TYPES, type AiMemory, type MemoryExample, type MemoryRule } from '@shared/ai'
import { words } from '@shared/car-words'
import { t } from '@shared/i18n'
import { JsonFile } from '../json-file'

/** Пам'ять правок: власні правила й приклади помилок моделі. Файл ai_feedback.json, його можна перенести на інший комп'ютер. */

const MAX_CROP = 80_000
const line = (max: number) => z.string().transform((v) => v.replace(/\s+/g, ' ').trim().slice(0, max))
const id = z.string().regex(/^[\w-]{1,80}$/)
const rule = z.object({ id, text: line(MAX_RULE_LENGTH).refine((v) => v !== ''), enabled: z.boolean().catch(true) })
const example = z.object({
  id,
  at: z.number().catch(0),
  videoId: line(20).catch(''),
  shotId: z.number().int().catch(0),
  kind: z.enum(['top', 'dropped', 'car']),
  reason: z.enum(REASONS).nullable().catch(null),
  aiCar: line(60).catch(''),
  shotType: z.enum(SHOT_TYPES).catch('other'),
  angle: z.enum(ANGLES).catch('mixed'),
  hypeScore: z.number().min(1).max(10).catch(5),
  note: line(80).catch(''),
  car: line(60).catch(''),
  // Лише JPEG: файл могли прислати, а картинка йде і в інтерфейс, і в запити.
  crop: z.string().max(MAX_CROP).regex(/^\/9j\/[A-Za-z0-9+/]+=*$/).nullable().catch(null)
})

const list = <T>(value: unknown, schema: z.ZodType<T>): T[] =>
  Array.isArray(value)
    ? value.flatMap((item) => {
        const parsed = schema.safeParse(item)
        return parsed.success ? [parsed.data] : []
      })
    : []

const unique = <T extends { id: string }>(items: T[]): T[] => [...new Map(items.toReversed().map((item) => [item.id, item])).values()].toReversed()
const newest = (items: MemoryExample[]): MemoryExample[] => unique(items).sort((a, b) => b.at - a.at).slice(0, MAX_EXAMPLES)

/** Зіпсовані записи пропускає, решту лишає. */
export function toMemory(data: unknown): AiMemory {
  const raw = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>
  return { enabled: raw.enabled !== false, rules: unique(list(raw.rules, rule)).slice(0, MAX_RULES), examples: newest(list(raw.examples, example)) }
}

interface Deps {
  path: string
  emit: (memory: AiMemory) => void
  onError: (error: Error) => void
}

export class MemoryStore {
  private memory: AiMemory = toMemory(null)
  private readonly file: JsonFile<unknown>

  constructor(private readonly deps: Deps) {
    this.file = new JsonFile(deps.path, deps.onError)
  }

  /** Битий файл не заважає запуску: він лишається поруч як .corrupt, а пам'ять береться з копії або з нуля. */
  async load(): Promise<{ recovered: boolean }> {
    const { data, recovered } = await this.file.load()
    this.memory = toMemory(data)
    return { recovered }
  }

  flush(): Promise<void> {
    return this.file.flush()
  }

  state(): AiMemory {
    return this.memory
  }

  private set(next: Partial<AiMemory>): void {
    this.memory = { ...this.memory, ...next }
    this.file.schedule(() => ({ version: 1, ...this.memory }))
    this.deps.emit(this.memory)
  }

  setEnabled(enabled: boolean): void {
    this.set({ enabled })
  }

  saveRule(input: { id: string | null; text: string; enabled: boolean }): void {
    const { rules } = this.memory
    const parsed = rule.safeParse({ id: input.id ?? randomUUID(), text: input.text, enabled: input.enabled })
    if (!parsed.success) throw new Error(t('Впишіть правило'))
    const next: MemoryRule = parsed.data
    if (input.id !== null) return this.set({ rules: rules.map((r) => (r.id === input.id ? next : r)) })
    if (rules.some((r) => r.text.toLowerCase() === next.text.toLowerCase())) throw new Error(t('Таке правило вже є'))
    if (rules.length >= MAX_RULES) throw new Error(t('Правил уже {0}. Видаліть зайве, щоб додати нове', MAX_RULES))
    this.set({ rules: [next, ...rules] })
  }

  /** Новий приклад витісняє найстаріший, тож файл не росте. */
  put(next: MemoryExample): void {
    this.set({ examples: newest([next, ...this.memory.examples.filter((e) => e.id !== next.id)]) })
  }

  remove(ids: string[]): void {
    const gone = (item: { id: string }): boolean => ids.includes(item.id)
    if (![...this.memory.rules, ...this.memory.examples].some(gone)) return
    this.set({ rules: this.memory.rules.filter((r) => !gone(r)), examples: this.memory.examples.filter((e) => !gone(e)) })
  }

  export(): string {
    return JSON.stringify({ app: 'ClipVault', version: 1, ...this.memory }, null, 2)
  }

  /** Додає до наявного, а не замінює. Повертає, скільки записів справді додалося. */
  import(text: string): number {
    let data: unknown
    try {
      data = JSON.parse(text.replace(/^\uFEFF/, ''))
    } catch {
      data = null
    }
    const incoming = toMemory(data)
    if (!incoming.rules.length && !incoming.examples.length) throw new Error(t('У цьому файлі немає пам’яті ШІ з ClipVault'))
    const { rules, examples } = this.memory
    const known = new Set([...rules, ...examples].map((item) => item.id))
    const texts = new Set(rules.map((r) => r.text.toLowerCase()))
    const nextRules = [...rules, ...incoming.rules.filter((r) => !known.has(r.id) && !texts.has(r.text.toLowerCase()))].slice(0, MAX_RULES)
    const nextExamples = newest([...examples, ...incoming.examples])
    const added = [...nextRules, ...nextExamples].filter((item) => !known.has(item.id)).length
    this.set({ rules: nextRules, examples: nextExamples })
    return added
  }
}

/** Найкорисніші приклади: свіжі, про машини з цього відео і не однакові між собою. */
export function pickExamples(memory: AiMemory, cars: string[], limit = 6): MemoryExample[] {
  if (!memory.enabled) return []
  const wanted = new Set(cars.flatMap(words).filter((w) => w.length > 1))
  const rest = memory.examples.map((item, index) => ({
    item,
    score: 1 - index / MAX_EXAMPLES + (words(`${item.aiCar} ${item.car}`).some((w) => wanted.has(w)) ? 1 : 0) + (item.kind === 'car' ? 0.5 : 0)
  }))
  const used = new Map<string, number>()
  const kind = (e: MemoryExample): string => `${e.kind}|${e.reason}|${e.kind === 'car' ? `${e.aiCar}|${e.car}` : ''}`
  const chosen: MemoryExample[] = []
  while (chosen.length < limit && rest.length) {
    const value = (r: (typeof rest)[number]): number => r.score - (used.get(kind(r.item)) ?? 0) * 0.8
    const best = rest.reduce((a, b) => (value(b) > value(a) ? b : a))
    rest.splice(rest.indexOf(best), 1)
    used.set(kind(best.item), (used.get(kind(best.item)) ?? 0) + 1)
    chosen.push(best.item)
  }
  return chosen
}
