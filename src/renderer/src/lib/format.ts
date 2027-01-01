import type { Clip, Project, ProjectStatus } from '@shared/types'

const MB = 1024 ** 2
const GB = 1024 ** 3
const number = (value: number, digits: number): string =>
  value.toLocaleString('uk-UA', { maximumFractionDigits: digits })

export function formatBytes(bytes: number): string {
  if (bytes >= GB) return `${number(bytes / GB, bytes >= 100 * GB ? 0 : 2)} GB`
  if (bytes >= MB) return `${number(bytes / MB, bytes >= 10 * MB ? 0 : 1)} MB`
  return bytes > 0 ? '< 1 MB' : '0 MB'
}

const rules = new Intl.PluralRules('uk')
export function plural(count: number, one: string, few: string, many: string): string {
  const form = rules.select(count)
  return `${count} ${form === 'one' ? one : form === 'few' ? few : many}`
}
export const files = (count: number): string => plural(count, 'файл', 'файли', 'файлів')
export const clipsCount = (count: number): string => plural(count, 'кліп', 'кліпи', 'кліпів')
export const segmentsCount = (count: number): string => plural(count, 'відрізок', 'відрізки', 'відрізків')

export function formatDate(iso: string): string {
  const date = new Date(iso)
  const sameYear = date.getFullYear() === new Date().getFullYear()
  return date.toLocaleDateString('uk-UA', { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) })
}
export const formatDateTime = (iso: string): string =>
  new Date(iso).toLocaleString('uk-UA', { dateStyle: 'long', timeStyle: 'short' })

export const STATUS: Record<ProjectStatus, { label: string; dot: string }> = {
  active: { label: 'В роботі', dot: 'bg-fg' },
  done: { label: 'Готово', dot: 'bg-ok' },
  cleaned: { label: 'Очищено', dot: 'bg-line-strong' }
}

export const allClips = (project: Project): Clip[] => project.sources.flatMap((s) => s.clips)
export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))
