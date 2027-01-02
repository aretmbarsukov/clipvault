import { locale } from './i18n'

const MB = 1024 ** 2
const GB = 1024 ** 3
const number = (value: number, digits: number): string =>
  value.toLocaleString(locale(), { maximumFractionDigits: digits })

/** «26,2» */
export const formatSeconds = (seconds: number): string => seconds.toLocaleString(locale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 })

export function formatBytes(bytes: number): string {
  if (bytes >= GB) return `${number(bytes / GB, bytes >= 100 * GB ? 0 : 2)} GB`
  if (bytes >= MB) return `${number(bytes / MB, bytes >= 10 * MB ? 0 : 1)} MB`
  return bytes > 0 ? '< 1 MB' : '0 MB'
}
