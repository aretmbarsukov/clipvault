import { t } from '@shared/i18n'
import type { LogLine, StreamFailure, StreamInfo, StreamRequest } from '@shared/types'
import { AppError } from './errors'
import type { Projects } from './projects'
import { planPreview, type MediaFormat, type PreviewPlan } from './services/formats'
import { JobCancelled } from './services/job'
import type { StreamProxy } from './stream-proxy'
import type { Video, Videos } from './videos'

interface Player {
  controller: AbortController
  videoId: string
  /** Коли отримано останні адреси: оновлення має бути новішим за них. */
  fetchedAt: number
  streamIds: string[]
}

interface Deps {
  projects: Projects
  videos: Videos
  proxy: StreamProxy
  log: (line: LogLine) => void
}

const describe = ({ video, audio }: PreviewPlan): string => {
  const codec = (f: MediaFormat): string => [f.video?.codec, f.audio?.codec].flatMap((c) => c?.split('/')[1] ?? []).join('+')
  return `${video.video!.height}p${video.video!.fps || ''} ${[video, ...(audio ? [audio] : [])].map((f) => `${f.id} ${codec(f)}`).join(' + ')}`
}

/** Потоки відкритих плеєрів. Плеєр має щонайбільше один активний запит і одну пару потоків. */
export class Streams {
  private readonly players = new Map<string, Player>()

  constructor(private readonly deps: Deps) {}

  async resolve(request: StreamRequest): Promise<StreamInfo> {
    const { projects, videos, proxy } = this.deps
    const project = projects.get(request.projectId)
    const videoId = project.sources.find((s) => s.id === request.sourceId)?.videoId
    if (!videoId || !request.playerId) throw new Error(t('Вставте посилання на відео YouTube'))

    const previous = this.players.get(request.playerId)
    previous?.controller.abort()
    const same = previous?.videoId === videoId ? previous : undefined
    const player: Player = { controller: new AbortController(), videoId, fetchedAt: same?.fetchedAt ?? 0, streamIds: previous?.streamIds ?? [] }
    this.players.set(request.playerId, player)

    const { signal } = player.controller
    const video = await videos.get(videoId, project.options.cookies, { signal, newerThan: request.refresh ? player.fetchedAt : 0 })
    if (signal.aborted) throw new JobCancelled()
    player.fetchedAt = video.fetchedAt
    projects.setMeta(request.projectId, request.sourceId, videoId, video.meta)
    const plan = this.plan(video, request)
    this.deps.log({ text: `[${t('плеєр')}] ${describe(plan)}`, transient: false })

    const opened = await Promise.all([plan.video, ...(plan.audio ? [plan.audio] : [])].map((format) => proxy.register(format)))
    if (signal.aborted) {
      opened.forEach(({ id }) => proxy.release(id))
      throw new JobCancelled()
    }
    player.streamIds.forEach((id) => proxy.release(id))
    player.streamIds = opened.map(({ id }) => id)
    return {
      videoUrl: opened[0]!.url,
      audioUrl: opened[1]?.url ?? null,
      videoFormat: plan.video.id,
      audioFormat: plan.audio?.id ?? null,
      height: plan.video.video!.height,
      fps: plan.video.video!.fps,
      hasSound: Boolean(plan.video.audio ?? plan.audio),
      durationSec: video.meta.durationSec
    }
  }

  private plan(video: Video, { support, quality, exclude }: StreamRequest): PreviewPlan {
    const plan = planPreview(video.formats, support, quality, exclude)[0]
    if (plan) return plan
    if (video.noRuntime) throw new AppError(t('Без Deno YouTube не віддає потоки для перегляду. Встановіть його командою нижче'), 'deno')
    if (exclude.length) throw new AppError(t('Жоден із доступних форматів не відтворюється в цій версії ClipVault'), 'format')
    throw new AppError(t('YouTube не дає прямого потоку для цього відео. Так буває з трансляціями та щойно викладеними відео'), 'format')
  }

  failure(playerId: string): StreamFailure | null {
    const failures = this.players.get(playerId)?.streamIds.map((id) => this.deps.proxy.failure(id)) ?? []
    return failures.find((f) => f === 'expired') ?? failures.find((f) => f !== null) ?? null
  }

  release(playerId: string): void {
    const player = this.players.get(playerId)
    if (!player) return
    this.players.delete(playerId)
    player.controller.abort()
    player.streamIds.forEach((id) => this.deps.proxy.release(id))
  }

  releaseAll(): void {
    for (const id of [...this.players.keys()]) this.release(id)
  }

  async close(): Promise<void> {
    this.releaseAll()
    await this.deps.proxy.close()
  }
}
