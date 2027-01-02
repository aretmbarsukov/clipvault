import type { Car } from '@shared/ai'
import { words } from '@shared/car-words'

/** Локальна звірка назв машин: ловить дублікати без запиту й не дає злити різні кузови. */

const BRANDS = ['bmw', 'audi', 'mercedes', 'porsche', 'toyota', 'nissan', 'honda', 'ford', 'dodge', 'lamborghini', 'ferrari', 'mclaren', 'subaru', 'volkswagen', 'chevrolet', 'lexus', 'mazda', 'mitsubishi']
/** Модель, яка сама видає марку: «m3_g80_black» без слова BMW. */
const BRAND_BY_MODEL: [RegExp, string][] = [
  [/^(m[2-8]|m[1-8]40i?|x[3-7]m|e(30|36|39|46|60|9[0-2])|f(1[0-3]|8\d|9\d)|g([238]\d|9\d))$/, 'bmw'], [/^(rs[3-7q]|rsq8|r8|s[3-8])$/, 'audi'], [/^(amg|a(35|45)s?|c(43|63)s?|e(53|55|63)s?|g(55|63|65)|cls\d{2}|gt63)$/, 'mercedes'],
  [/^(911|cayman|boxster|taycan|panamera|cayenne|macan)$/, 'porsche'], [/^supra$/, 'toyota'], [/^(gtr|skyline)$/, 'nissan'], [/^mustang$/, 'ford'], [/^(challenger|charger)$/, 'dodge']
]
/** Код кузова залежить від марки: G63 це Mercedes, а G80 це BMW. */
const BODY: Record<string, RegExp> = {
  bmw: /^[efg]\d{2}$/, audi: /^(c[5-8]|b[5-9]|8[jlnpvy])$/, mercedes: /^[wcxsr]\d{3}$/, porsche: /^(9[369]\d|97\d|98[12]|718)$/, toyota: /^a[789]\d$/, nissan: /^r3[2-5]$/
}
const COLORS = ['black', 'white', 'grey', 'blue', 'red', 'green', 'yellow', 'orange', 'purple', 'brown', 'pink', 'gold']
const FILLER = new Set(['amg', 'benz', 'competition', 'coupe', 'sedan', 'avant', 'touring', 'wagon', 'dark', 'light', 'matte', 'metallic', 'unknown', 'car'])

interface Traits {
  brand: string | null
  body: string | null
  color: string | null
  /** Решта слів: модель. */
  model: string[]
}

export function traits(car: Pick<Car, 'key' | 'model' | 'color'>): Traits {
  const all = [...new Set(words(`${car.model} ${car.key.replaceAll('_', ' ')}`))]
  const brand = all.find((w) => BRANDS.includes(w)) ?? BRAND_BY_MODEL.find(([pattern]) => all.some((w) => pattern.test(w)))?.[1] ?? null
  const pattern = brand ? BODY[brand] : undefined
  const body = (pattern && all.find((w) => pattern.test(w))) ?? null
  const color = words(car.color).find((w) => COLORS.includes(w)) ?? all.find((w) => COLORS.includes(w)) ?? null
  return { brand, body, color, model: all.filter((w) => w !== brand && w !== body && !COLORS.includes(w) && !FILLER.has(w)) }
}

/** Різні марки або різні кузови: це точно не та сама машина, хоч би що казав запит на об'єднання. */
export function differ(a: Car, b: Car): boolean {
  const [x, y] = [traits(a), traits(b)]
  return (x.brand !== null && y.brand !== null && x.brand !== y.brand) || (x.body !== null && y.body !== null && x.body !== y.body)
}

const includes = (big: string[], small: string[]): boolean => small.every((w) => big.includes(w))

/**
 * Очевидні дублікати: «bmw_g80» і «m3_g80_black», «BMW M3» і «BMW M3 G80» того самого кольору.
 * Якщо кандидатів кілька, не вгадуємо: дві темні BMW мають лишитися двома групами.
 */
export function duplicates(cars: Car[]): { to: string; from: string[] }[] {
  const info = cars.map((car) => ({ car, ...traits(car) }))
  const detail = (i: (typeof info)[number]): number => (i.body ? 4 : 0) + (i.color ? 2 : 0) + i.model.length
  const fits = (small: (typeof info)[number], big: (typeof info)[number]): boolean => {
    if (small === big || !small.brand || small.brand !== big.brand || detail(small) > detail(big)) return false
    if (small.color && big.color && small.color !== big.color) return false
    if (small.body && big.body) return small.body === big.body && (includes(big.model, small.model) || includes(small.model, big.model))
    // Без коду кузова потрібні та сама модель і той самий колір.
    return !small.body && small.model.length > 0 && includes(big.model, small.model) && small.color !== null && small.color === big.color
  }
  const merged = new Set<string>()
  const result: { to: string; from: string[] }[] = []
  for (const small of [...info].sort((a, b) => detail(a) - detail(b))) {
    const options = info.filter((big) => !merged.has(big.car.key) && fits(small, big))
    // Однакові за описом ключі рахуємо за одного кандидата.
    const kinds = new Set(options.map((o) => `${o.body}|${o.color}`))
    if (!options.length || kinds.size > 1) continue
    const to = options.sort((a, b) => detail(b) - detail(a))[0]!
    merged.add(small.car.key)
    result.push({ to: to.car.key, from: [small.car.key] })
  }
  return result
}
