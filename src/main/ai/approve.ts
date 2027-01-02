import { approvedClips } from '@shared/cut'
import { t } from '@shared/i18n'
import { appendLines } from '@shared/timecode-tools'
import type { Project } from '@shared/types'
import type { ClipRef, Projects } from '../projects'
import type { Analyzer } from './analyzer'

/** Єдиний шлях із чорнової нарізки в завантаження: лише залишені кліпи, лише після явної згоди. */
export async function approveCut(projects: Projects, analyzer: Analyzer, projectId: string, sourceId: string): Promise<ClipRef[]> {
  const source = projects.get(projectId).sources.find((s) => s.id === sourceId)
  await analyzer.flush()
  const analysis = source?.videoId ? await analyzer.load(source.videoId) : null
  if (!source?.videoId || !analysis) throw new Error(t('Розбір цього відео не знайдено'))
  const { ids, lines } = approvedClips(analysis, source.timecodes)
  if (!ids.length) throw new Error(t('У нарізці не лишилося жодного кліпу'))
  if (lines.length) projects.updateSource(projectId, sourceId, { timecodes: appendLines(source.timecodes, lines) })
  projects.selectClips(projectId, ids.map((clipId) => ({ sourceId, clipId })), true)
  await analyzer.approve(source.videoId, ids)
  await projects.rescan(projectId)
  const clips = projects.get(projectId).sources.find((s) => s.id === sourceId)?.clips ?? []
  return clips.filter((c) => ids.includes(c.id) && !c.fileName).map((c) => ({ sourceId, clipId: c.id }))
}

/** Прибирає легкі копії, затверджена нарізка з яких уже вся на диску. */
export async function releaseProxies(project: Project, analyzer: Analyzer): Promise<void> {
  for (const { videoId, clips } of project.sources) {
    if (videoId) await analyzer.release(videoId, new Set(clips.filter((c) => c.fileName).map((c) => c.id)))
  }
}
