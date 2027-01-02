import { locale, t } from '@shared/i18n'
import { codecLabel } from '@shared/media'
import { ENCODER_LABELS, type Clip, type EncoderId, type RenderResult, type SourceSummary } from '@shared/types'
import { clipsCount } from './format'

const number = (value: number): string => value.toLocaleString(locale(), { maximumFractionDigits: 1 })

/** «4 кліпи з 2160p60 HDR→SDR». */
function sourceLine({ tier, fps, hdr, tone, from, missed, count }: SourceSummary): string {
  const color = !hdr ? '' : tone === 'none' ? ' HDR' : ' HDR→SDR'
  const notes = [from === 'proxy' ? t('з легкої копії') : null, tone === 'plain' ? t('без zscale, перевірте колір') : null, missed ? t('{0}p недоступно', missed) : null].filter(Boolean)
  return `${t('{0} з {1}', clipsCount(count), `${tier}p${fps || ''}${color}`)}${notes.length ? ` (${notes.join(', ')})` : ''}`
}

const encoderLine = (encoder: EncoderId, failed: EncoderId | null): string =>
  failed ? t('Енкодер: {0}, бо {1} не впорався', ENCODER_LABELS[encoder], ENCODER_LABELS[failed]) : t('Енкодер: {0}', ENCODER_LABELS[encoder])

/** Звідки насправді взялися скачані кліпи. Порожньо для скачаних до версії 1.8. */
export function clipsSummary(clips: Clip[]): string {
  const ready = clips.flatMap((c) => (c.fileName && c.origin ? [c.origin] : []))
  const groups = new Map<string, SourceSummary>()
  for (const { tier, fps, hdr, tone, from, wanted } of ready) {
    const entry = { tier, fps, hdr, tone, from, missed: wanted !== 'best' && tier < Number(wanted) ? wanted : null }
    const key = JSON.stringify(entry)
    groups.set(key, { ...entry, count: (groups.get(key)?.count ?? 0) + 1 })
  }
  const encoders = new Map(ready.flatMap((o) => (o.encoder ? [[`${o.encoder}/${o.failedEncoder}`, encoderLine(o.encoder, o.failedEncoder)] as const] : [])))
  return [...[...groups.values()].sort((a, b) => b.count - a.count).map(sourceLine), ...encoders.values()].join(' · ')
}

export const renderSummary = ({ media, mbps, durationSec }: RenderResult): string =>
  t('Експортовано: {0}×{1} · {2} fps · {3} SDR · {4} Mbps · {5} с', media.width, media.height, number(media.fps), codecLabel(media), number(mbps), number(durationSec))

export const renderSources = ({ sources, encoder, failedEncoder }: RenderResult): string => [...sources.map(sourceLine), encoderLine(encoder, failedEncoder)].join(' · ')
