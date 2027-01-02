import { t } from '@shared/i18n'
import { statfs } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Analysis } from '@shared/ai'
import { approvedClips } from '@shared/cut'
import { exportPlan, exportWarnings, slotSeconds } from '@shared/edl'
import type { DownloadForecast, DownloadScope, ForecastOptions, RenderForecast, SourceForecast, SpaceForecast } from '@shared/forecast'
import { formatBytes } from '@shared/format'
import { availableLabels, QUALITIES, sizeLabel, streamLabel, streamWarnings, tierOf, type DownloadWish, type Quality } from '@shared/quality'
import type { Clip, CookiesBrowser, Project, Source, VideoMeta } from '@shared/types'
import { noSdrMessage, type Conform, type Exec } from './conform/conform'
import { checkSpace, estimateBytes, SPACE_FACTOR } from './conform/disk'
import { planRanges, type Range } from './conform/ranges'
import type { ClipRef, Projects } from './projects'
import { slotMedia } from './render/render'

interface Deps {
  projects: Projects
  conform: Conform
  /** Вільне місце на диску, де лежить ця папка. */
  freeBytes: (path: string) => Promise<number | null>
  toneMapping: () => Promise<boolean>
  exec: Exec
  fetchMeta: (videoId: string, cookies: CookiesBrowser, fresh: boolean) => Promise<VideoMeta>
  analysis: (videoId: string) => Promise<Analysis | null>
}

interface Wanted {
  source: Source
  ranges: Range[]
}

const MBIT = 1_000_000 / 8
/** Проміжні кліпи майже без втрат, тож у кілька разів важчі за готовий ролик. */
const DRAFT_WEIGHT = 3

/** Що саме буде скачано, з якої якості та чи вистачить місця. Нічого не качає, крім списку форматів. */
export class Forecaster {
  constructor(private readonly deps: Deps) {}

  async download(projectId: string, scope: DownloadScope | { kind: 'refs'; refs: ClipRef[] }, { wish: patch = {}, fresh = false, offline = false }: ForecastOptions & { offline?: boolean } = {}): Promise<DownloadForecast> {
    const errors = new Map<string, string>()
    const wanted = await this.wanted(this.deps.projects.get(projectId), scope)
    if (!offline) {
      // Спершу свіжі дані: у щойно опублікованих роликів 4K з'являється згодом.
      await Promise.all(
        wanted.map(async ({ source }) => {
          if (!fresh && source.meta?.streams.length) return
          try {
            const meta = await this.deps.fetchMeta(source.videoId!, this.deps.projects.get(projectId).options.cookies, fresh)
            this.deps.projects.setMeta(projectId, source.id, source.videoId!, meta)
          } catch (error) {
            if (!source.meta?.streams.length) errors.set(source.id, (error as Error).message)
          }
        })
      )
    }
    const project = this.deps.projects.get(projectId)
    const current = wanted.map(({ source, ranges }) => ({ source: project.sources.find((s) => s.id === source.id) ?? source, ranges }))
    const wish: DownloadWish = { quality: project.options.quality, fpsCap: project.options.fpsCap, color: project.options.color, ...patch }
    const toneMapping = await this.deps.toneMapping()
    const sources = await Promise.all(current.map((item) => this.source(project, item, wish, toneMapping, errors.get(item.source.id) ?? null)))
    const downloadBytes = total(sources)
    const space = await this.space(project, downloadBytes, downloadBytes)

    let fits: Quality | null = null
    if (!space.enough) {
      const order = QUALITIES.map((q) => q.value)
      for (const quality of order.slice(0, order.indexOf(wish.quality)).reverse()) {
        const smaller = total(await Promise.all(current.map((item) => this.source(project, item, { ...wish, quality }, toneMapping, null))))
        if (smaller < downloadBytes && checkSpace(smaller, space.freeBytes).enough) {
          fits = quality
          break
        }
      }
    }
    return { ...space, clips: wanted.reduce((sum, { ranges }) => sum + ranges.length, 0), sources, fits }
  }

  async render(projectId: string): Promise<RenderForecast> {
    const project = this.deps.projects.get(projectId)
    const { montage } = project
    const toneMapping = await this.deps.toneMapping()
    const slots = montage.slots.filter((slot) => slot.enabled)
    for (const videoId of new Set(slots.map((slot) => slot.videoId))) await this.deps.conform.inspectProxy(videoId, this.deps.exec)
    const media = await Promise.all(slots.map((slot) => slotMedia(this.deps.conform, project, slot, toneMapping)))
    const best = new Map(project.sources.flatMap((s) => (s.meta?.streams.length ? [[s.id, Math.max(...s.meta.streams.map(tierOf))] as const] : [])))
    const used = slots.flatMap((slot, i) => (media[i] ? [{ slot, media: media[i], best: best.get(slot.sourceId) }] : []))
    const plan = exportPlan(montage.export, used.map((u) => u.media))

    let downloadBytes = 0
    for (const source of project.sources) {
      const missing = used.filter((u) => u.slot.sourceId === source.id && !u.media.local)
      const stream = missing[0]?.media.choice?.stream
      if (stream) downloadBytes += bytesFor(source, stream, missing.map(({ slot }) => ({ startSec: slot.sourceStart, endSec: slot.sourceEnd })))
    }
    const durationSec = slots.reduce((sum, slot) => sum + slotSeconds(slot), 0)
    const outputBytes = Math.round(plan.mbps * MBIT * durationSec)
    return {
      ...(await this.space(project, downloadBytes, downloadBytes + (outputBytes * DRAFT_WEIGHT) / SPACE_FACTOR)),
      plan,
      durationSec: Math.round(durationSec * 10) / 10,
      slots: slots.map(({ id }, i) => ({ id, label: media[i] ? sizeLabel(media[i]) : null, local: media[i]?.local ?? false })),
      missing: used.filter((u) => !u.media.local).length,
      outputBytes,
      warnings: exportWarnings(plan, montage.export, used)
    }
  }

  private async space(project: Project, downloadBytes: number, weight: number): Promise<SpaceForecast> {
    // Шматки лежать у кореневій папці, готове відео в папці проєкту: диски можуть бути різні.
    const free = (await Promise.all([this.deps.freeBytes(project.folder), this.deps.freeBytes(this.deps.conform.dir())])).filter((bytes) => bytes !== null)
    const { bytes: cacheBytes } = await this.deps.conform.storage()
    return { downloadBytes, cacheBytes, ...checkSpace(weight, free.length ? Math.min(...free) : null) }
  }

  private async wanted(project: Project, scope: DownloadScope | { kind: 'refs'; refs: ClipRef[] }): Promise<Wanted[]> {
    const pick = async (source: Source): Promise<Range[]> => {
      const ranges = (clips: Clip[]): Range[] => clips.filter((c) => !c.orphan).map((c) => ({ startSec: c.startMs / 1000, endSec: c.endMs / 1000 }))
      switch (scope.kind) {
        case 'missing':
          return ranges(source.clips.filter((c) => c.selected && !c.fileName))
        case 'all':
          return ranges(source.clips.filter((c) => c.selected))
        case 'refs':
          return ranges(source.clips.filter((c) => scope.refs.some((ref) => ref.sourceId === source.id && ref.clipId === c.id)))
        case 'clip':
          return source.id === scope.sourceId ? ranges(source.clips.filter((c) => c.id === scope.clipId)) : []
        case 'cut': {
          const analysis = source.id === scope.sourceId ? await this.deps.analysis(source.videoId!) : null
          if (!analysis) return []
          const ready = new Set(source.clips.filter((c) => c.fileName).map((c) => c.id))
          return approvedClips(analysis, source.timecodes)
            .ids.filter((id) => !ready.has(id))
            .map((id) => {
              const [startMs, endMs] = id.split('-').map(Number)
              return { startSec: startMs! / 1000, endSec: endMs! / 1000 }
            })
        }
      }
    }
    const picked = await Promise.all(project.sources.filter((s) => s.videoId).map(async (source) => ({ source, ranges: await pick(source) })))
    return picked.filter(({ ranges }) => ranges.length)
  }

  private async source(project: Project, { source, ranges }: Wanted, wish: DownloadWish, toneMapping: boolean, failure: string | null): Promise<SourceForecast> {
    const { conform, exec } = this.deps
    const streams = source.meta?.streams ?? []
    const { options } = project
    const input = { videoId: source.videoId!, meta: source.meta, wish, toneMapping, noAudio: options.noAudio, canConvert: wish.color !== 'hdr' && (options.precise || options.h264) }
    await conform.inspectProxy(input.videoId, exec)
    const found = await Promise.all(ranges.map((range) => conform.local(input, range)))
    const choice = conform.choose(input)
    const missing = ranges.filter((_, i) => !found[i])
    const proxied = found.filter((f) => f === 'proxy').length
    return {
      sourceId: source.id,
      title: source.meta?.title || source.url,
      clips: ranges.length,
      cached: found.filter((f) => f === 'cache').length,
      proxied,
      available: availableLabels(streams),
      choice: choice && streamLabel(choice.stream),
      warnings: choice && proxied < ranges.length ? [...streamWarnings(choice, streams, wish), ...(choice.tone === 'plain' ? [t('Цей ffmpeg не має zscale: HDR стане 8-бітним без корекції, кольори можуть бути блідими')] : [])] : [],
      bytes: choice ? bytesFor(source, choice.stream, missing) : 0,
      error: failure ?? (streams.length && !choice ? noSdrMessage() : null)
    }
  }
}

const total = (sources: SourceForecast[]): number => sources.reduce((sum, s) => sum + s.bytes, 0)

function bytesFor({ meta }: Source, stream: Parameters<typeof estimateBytes>[0]['stream'], ranges: Range[]): number {
  if (!ranges.length) return 0
  const durationSec = meta?.durationSec ?? null
  const seconds = planRanges(ranges, durationSec).ranges.reduce((sum, r) => sum + r.endSec - r.startSec, 0)
  return estimateBytes({ stream, audioBytes: meta?.audioBytes ?? null, durationSec, seconds })
}

/** Папки може ще не бути: піднімаємося до найближчої наявної. */
export async function freeBytes(folder: string): Promise<number | null> {
  for (let path = folder; ; path = dirname(path)) {
    const info = await statfs(path).catch(() => null)
    if (info) return info.bavail * info.bsize
    if (dirname(path) === path) return null
  }
}

/** Скільки потрібно, скільки є і що з цим зробити. */
export function spaceMessage({ neededBytes, freeBytes: free, cacheBytes }: SpaceForecast, fits: Quality | null): string {
  const label = QUALITIES.find((q) => q.value === fits)?.label
  const advice = [...(label ? [t('оберіть {0}', label)] : []), ...(cacheBytes > 0 ? [t('очистіть кеш вихідників ({0})', formatBytes(cacheBytes))] : [])]
  const main = t('Замало місця на диску: потрібно близько {0}, вільно {1}', formatBytes(neededBytes), formatBytes(free ?? 0))
  return advice.length ? t('{0}. Щоб продовжити, {1}', main, advice.join(` ${t('або')} `)) : main
}
