import { RU } from './ru'
import type { Language } from './types'

export type TextKey = keyof typeof RU

let language: Language = 'uk'

export const setLanguage = (next: Language): void => void (language = next)
/** Мова для чисел і дат. */
export const locale = (): string => (language === 'ru' ? 'ru-RU' : 'uk-UA')

/** Текст поточною мовою. Ключ без перекладу не пройде перевірку типів. */
export function t(key: TextKey, ...args: (string | number | null | undefined)[]): string {
  const text: string = language === 'ru' ? RU[key] : key
  return args.length ? text.replace(/\{(\d)\}/g, (_, index) => String(args[Number(index)] ?? '')) : text
}

/** Для підписів зі сталих списків: те, чого немає у словнику, лишається як є. */
export const translate = (text: string): string => (text in RU ? t(text as TextKey) : text)
