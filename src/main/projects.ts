import { t } from '@shared/i18n'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, rm, rmdir } from 'node:fs/promises'
import { dirname, join, parse, resolve } from 'node:path'
import { parseYouTubeId, watchUrl } from '@shared/youtube'
import type {
  AppEvent,
  CleanupPreview,
  Clip,
  DeleteMode,
  DownloadOptions,
  Project,
  ProjectStatus,
  RenderResult,
  Settings,
  Source,
  VideoMeta
} from '@shared/types'
import { syncSlots, type Montage } from '@shared/edl'
import { clipPath, fileSize, measureFolder, removeEmptyParent, removeTemp, samePath } from './folders'
import type { JsonFile } from './json-file'
import { safeName, uniqueName } from './naming'
import { syncClips, toExport, toOptions, toSlots } from './sanitize'

export interface ClipRef {
  sourceId: string
  clipId: string
}

interface Deps {
  file: JsonFile<unknown>
  emit: (event: AppEvent) => void
  settings: () => Settings
  trash: (path: string) => Promise<void>
}

const newSource = (): Source => ({ id: randomUUID(), url: '', videoId: null, meta: null, timecodes: '', clips: [] })

const KEEP_RENDERS = 12

/** Єдине місце, де змінюються проєкти. Кожна зміна зберігається і надсилається в інтерфейс. */
export class Projects {
  private items: Project[]

  constructor(
    initial: Project[],
    private readonly deps: Deps
  ) {
    this.items = initial
  }

  all(): Project[] {
    return this.items
  }

  get(id: string): Project {
    const project = this.items.find((p) => p.id === id)
    if (!project) throw new Error(t('Проєкт не знайдено'))
    return project
  }

  findClip(projectId: string, ref: ClipRef): { project: Project; source: Source; clip: Clip } | null {
    const project = this.items.find((p) => p.id === projectId)
    const source = project?.sources.find((s) => s.id === ref.sourceId)
    const clip = source?.clips.find((c) => c.id === ref.clipId)
    return project && source && clip ? { project, source, clip } : null
  }

  private save(): void {
    this.deps.file.schedule(() => ({ version: 1, projects: this.items }))
  }

  /** touch: чи вважати це зміною проєкту користувачем (впливає на дату оновлення). */
  private change(id: string, update: (project: Project) => Partial<Project>, touch = true): Project {
    const current = this.get(id)
    const changed = { ...current, ...update(current), ...(touch ? { updatedAt: new Date().toISOString() } : {}) }
    const slots = syncSlots(changed.montage.slots, changed.sources)
    const next = slots === changed.montage.slots ? changed : { ...changed, montage: { ...changed.montage, slots } }
    this.items = this.items.map((p) => (p.id === id ? next : p))
    this.save()
    this.deps.emit({ type: 'project', project: next })
    return next
  }

  private changeSource(projectId: string, sourceId: string, update: (source: Source) => Source, touch = true): void {
    this.change(
      projectId,
      (p) => {
        if (!p.sources.some((s) => s.id === sourceId)) throw new Error(t('Джерело не знайдено'))
        return { sources: p.sources.map((s) => (s.id === sourceId ? update(s) : s)) }
      },
      touch
    )
  }

  /** Тихо ігнорує кліпи, які встигли зникнути зі списку. */
  patchClip(projectId: string, ref: ClipRef, patch: Partial<Clip>): void {
    if (!this.findClip(projectId, ref)) return
    this.changeSource(
      projectId,
      ref.sourceId,
      (s) => syncClips({ ...s, clips: s.clips.map((c) => (c.id === ref.clipId ? { ...c, ...patch } : c)) }),
      false
    )
  }

  async create(input: { name: string; note: string; folder: string | null }): Promise<Project> {
    const name = input.name.trim().slice(0, 120) || t('Новий проєкт')
    const { folder, ownsFolder } = await this.prepareFolder(name, input.folder)
    return this.insert({ name, autoName: false, note: input.note.trim(), folder, ownsFolder, options: this.deps.settings().defaults, sources: [newSource()] })
  }

  /** Поки назва відео невідома, проєкт і папка названі його номером. */
  async quickStart(url: string): Promise<Project> {
    const videoId = parseYouTubeId(url)
    if (!videoId) throw new Error(t('Це не схоже на посилання на відео YouTube'))
    const name = `YouTube ${videoId}`
    const { folder, ownsFolder } = await this.prepareFolder(name, null)
    const source = { ...newSource(), url: watchUrl(videoId), videoId }
    return this.insert({ name, autoName: true, note: '', folder, ownsFolder, options: this.deps.settings().defaults, sources: [source] })
  }

  async duplicate(id: string): Promise<Project> {
    const original = this.get(id)
    const name = t('{0} (копія)', original.name)
    const { folder, ownsFolder } = await this.prepareFolder(name, null)
    const sources = original.sources.map((s) => syncClips({ ...s, id: randomUUID(), clips: [] }))
    return this.insert({ name, autoName: false, note: original.note, folder, ownsFolder, options: original.options, sources })
  }

  private insert(fields: Pick<Project, 'name' | 'autoName' | 'note' | 'folder' | 'ownsFolder' | 'options' | 'sources'>): Project {
    const now = new Date().toISOString()
    const project: Project = {
      ...fields,
      id: randomUUID(),
      status: 'active',
      createdAt: now,
      updatedAt: now,
      montage: { slots: [], export: this.deps.settings().exportDefaults, music: null },
      renders: [],
      stats: { bytes: 0, files: 0 }
    }
    this.items = [project, ...this.items]
    this.save()
    this.deps.emit({ type: 'project', project })
    return project
  }

  private async prepareFolder(name: string, custom: string | null): Promise<{ folder: string; ownsFolder: boolean }> {
    if (custom) {
      const folder = resolve(custom)
      if (parse(folder).root === folder) throw new Error(t('Оберіть папку, а не цілий диск'))
      const owner = this.items.find((p) => samePath(p.folder, folder))
      if (owner) throw new Error(t('Цю папку вже використовує проєкт «{0}»', owner.name))
      const existed = existsSync(folder)
      await this.makeFolder(folder)
      return { folder, ownsFolder: !existed }
    }
    const root = this.deps.settings().rootDir
    const isTaken = (candidate: string): boolean => {
      const path = join(root, candidate)
      return existsSync(path) || this.items.some((p) => samePath(p.folder, path))
    }
    const folder = join(root, uniqueName(safeName(name, 80, t('Проєкт')), '', isTaken))
    await this.makeFolder(folder)
    return { folder, ownsFolder: true }
  }

  private async makeFolder(folder: string): Promise<void> {
    try {
      await mkdir(folder, { recursive: true })
    } catch {
      throw new Error(t('Не вдалося створити папку {0}. Перевірте кореневу папку в налаштуваннях', folder))
    }
  }

  ensureFolder(id: string): Promise<void> {
    return this.makeFolder(this.get(id).folder)
  }

  update(id: string, patch: { name?: string; note?: string; status?: ProjectStatus }): void {
    const name = patch.name?.trim().slice(0, 120)
    this.change(id, () => ({
      ...(name ? { name, autoName: false } : {}),
      ...(patch.note === undefined ? {} : { note: patch.note.slice(0, 500) }),
      ...(patch.status === undefined ? {} : { status: patch.status })
    }))
  }

  updateOptions(id: string, patch: Partial<DownloadOptions>): void {
    this.change(id, (p) => ({ options: toOptions(patch, p.options) }))
  }

  /** Музику сюди не передають: шлях до файлу обирає лише вікно системи. */
  updateMontage(id: string, patch: { slots?: unknown; export?: unknown }): void {
    this.change(id, ({ montage, sources }) => ({
      montage: {
        ...montage,
        ...(patch.slots === undefined ? {} : { slots: toSlots(patch.slots, montage.slots, sources) }),
        ...(patch.export === undefined ? {} : { export: toExport(patch.export, montage.export) })
      }
    }))
  }

  setMusic(id: string, music: Montage['music']): void {
    this.change(id, ({ montage }) => ({ montage: { ...montage, music } }))
  }

  addRender(id: string, render: RenderResult): void {
    if (this.items.some((p) => p.id === id)) this.change(id, (p) => ({ renders: [render, ...p.renders].slice(0, KEEP_RENDERS) }))
  }

  /** Порожню картку замінює, інакше додає нову. */
  addSource(projectId: string, url: string): void {
    const added = { ...newSource(), url, videoId: parseYouTubeId(url) }
    const empty = url ? this.get(projectId).sources.find((s) => !s.url && !s.timecodes) : undefined
    this.change(projectId, (p) => ({
      sources: empty ? p.sources.map((s) => (s.id === empty.id ? added : s)) : [...p.sources, added]
    }))
  }

  updateSource(projectId: string, sourceId: string, patch: { url?: string; timecodes?: string }): void {
    this.changeSource(projectId, sourceId, (s) => {
      const url = patch.url ?? s.url
      const videoId = parseYouTubeId(url)
      const sameVideo = videoId === s.videoId
      if (!sameVideo && s.clips.some((c) => c.fileName || !['idle', 'error'].includes(c.status))) {
        throw new Error(t('У цього джерела вже є кліпи. Для іншого відео натисніть «Додати відео»'))
      }
      return syncClips({ ...s, url, videoId, meta: sameVideo ? s.meta : null, timecodes: patch.timecodes ?? s.timecodes })
    })
  }

  setMeta(projectId: string, sourceId: string, videoId: string, meta: VideoMeta): void {
    const source = this.items.find((p) => p.id === projectId)?.sources.find((s) => s.id === sourceId)
    // Поки дані завантажувалися, посилання могли змінити.
    if (source?.videoId !== videoId) return
    this.changeSource(projectId, sourceId, (s) => syncClips({ ...s, meta }), false)
    if (this.get(projectId).autoName && meta.title) void this.applyAutoName(projectId, meta.title.trim().slice(0, 120)).catch(() => {})
  }

  /** Папку перейменовує, лише доки вона порожня: шляхи до файлів не мають змінюватися. */
  private async applyAutoName(id: string, name: string): Promise<void> {
    const project = this.get(id)
    this.change(id, () => ({ name, autoName: false }), false)
    const unused = project.sources.every((s) => s.clips.every((c) => c.status === 'idle' && !c.fileName))
    const inRoot = samePath(dirname(project.folder), this.deps.settings().rootDir)
    if (!project.ownsFolder || !inRoot || !unused || (await readdir(project.folder)).length) return
    const { folder } = await this.prepareFolder(name, null)
    const busy = this.get(id).sources.some((s) => s.clips.some((c) => c.status !== 'idle'))
    // rmdir відмовиться, якщо в папці вже щось з'явилося, тоді лишаємо стару.
    const freed = !busy && (await rmdir(project.folder).then(() => true, () => false))
    if (freed) this.change(id, () => ({ folder }), false)
    else await rmdir(folder).catch(() => {})
  }

  selectClips(projectId: string, refs: ClipRef[], selected: boolean): void {
    const keys = new Set(refs.map((r) => `${r.sourceId}/${r.clipId}`))
    this.change(
      projectId,
      (p) => ({
        sources: p.sources.map((s) => ({
          ...s,
          clips: s.clips.map((c) => (keys.has(`${s.id}/${c.id}`) && c.selected !== selected ? { ...c, selected } : c))
        }))
      }),
      false
    )
  }

  async removeSource(projectId: string, sourceId: string): Promise<void> {
    const source = this.get(projectId).sources.find((s) => s.id === sourceId)
    if (!source) return
    const failed = await this.deleteClipFiles(projectId, source.clips.filter((c) => c.fileName).map((c) => ({ sourceId, clipId: c.id })), 'trash')
    if (failed) {
      await this.rescan(projectId)
      throw new Error(failedMessage(failed))
    }
    this.change(projectId, (p) => {
      const sources = p.sources.filter((s) => s.id !== sourceId)
      return { sources: sources.length ? sources : [newSource()] }
    })
    await this.rescan(projectId)
  }

  /** Звіряє записи з диском: розмір папки та файли, які видалили через Провідник. */
  async rescan(id: string): Promise<void> {
    const project = this.get(id)
    const sizes = new Map<string, number | null | 'unknown'>()
    for (const source of project.sources) {
      for (const clip of source.clips) {
        if (clip.fileName) sizes.set(clip.fileName, await fileSize(clipPath(project, clip.fileName)))
      }
    }
    const gone = new Set<string>()
    for (const { id: renderId, fileName } of project.renders) if ((await fileSize(clipPath(project, fileName))) === null) gone.add(renderId)
    const stats = await measureFolder(project.folder)
    const current = this.items.find((p) => p.id === id)
    if (!current) return

    let changed = gone.size > 0 || stats.bytes !== current.stats.bytes || stats.files !== current.stats.files
    const sources = current.sources.map((source) => {
      let sourceChanged = false
      const clips = source.clips.map((clip) => {
        const size = clip.fileName ? sizes.get(clip.fileName) : undefined
        if (size === undefined || size === 'unknown' || size === clip.sizeBytes) return clip
        sourceChanged = true
        if (size !== null) return { ...clip, sizeBytes: size }
        return { ...clip, fileName: null, sizeBytes: 0, status: clip.status === 'done' ? ('idle' as const) : clip.status }
      })
      changed ||= sourceChanged
      return sourceChanged ? syncClips({ ...source, clips }) : source
    })
    if (changed) this.change(id, (p) => ({ stats, sources, renders: p.renders.filter((r) => !gone.has(r.id)) }), false)
  }

  private clipRefs(project: Project): ClipRef[] {
    return project.sources.flatMap((s) => s.clips.filter((c) => c.fileName).map((c) => ({ sourceId: s.id, clipId: c.id })))
  }

  /** Видаляє лише файли, які створив ClipVault. Повертає кількість невдач. */
  private async deleteClipFiles(projectId: string, refs: ClipRef[], mode: DeleteMode): Promise<number> {
    let failed = 0
    for (const ref of refs) {
      const found = this.findClip(projectId, ref)
      if (!found?.clip.fileName) continue
      const path = clipPath(found.project, found.clip.fileName)
      try {
        const size = await fileSize(path)
        if (size === 'unknown') throw new Error(t('Диск недоступний'))
        if (size !== null) await (mode === 'trash' ? this.deps.trash(path) : rm(path, { maxRetries: 3, retryDelay: 100 }))
        await removeEmptyParent(found.project, found.clip.fileName)
        this.patchClip(projectId, ref, { fileName: null, sizeBytes: 0, status: 'idle', error: null })
      } catch {
        failed++
      }
    }
    return failed
  }

  async deleteClip(projectId: string, ref: ClipRef): Promise<void> {
    const failed = await this.deleteClipFiles(projectId, [ref], 'trash')
    await this.rescan(projectId)
    if (failed) throw new Error(failedMessage(failed))
  }

  async previewCleanup(ids: string[]): Promise<CleanupPreview> {
    const preview: CleanupPreview = { files: 0, bytes: 0, foreignFiles: 0, projects: [] }
    for (const id of ids) {
      await this.rescan(id)
      const project = this.get(id)
      const clips = project.sources.flatMap((s) => s.clips.filter((c) => c.fileName))
      const bytes = clips.reduce((sum, c) => sum + c.sizeBytes, 0)
      preview.files += clips.length
      preview.bytes += bytes
      preview.foreignFiles += Math.max(0, project.stats.files - clips.length)
      preview.projects.push({ id, name: project.name, files: clips.length, bytes })
    }
    return preview
  }

  /** Відео цих проєктів, яких немає в інших неочищених. */
  videosOnlyIn(ids: string[]): string[] {
    const videos = (project: Project): string[] => project.sources.flatMap((s) => (s.videoId ? [s.videoId] : []))
    const needed = new Set(this.items.filter((p) => !ids.includes(p.id) && p.status !== 'cleaned').flatMap(videos))
    return [...new Set(ids.flatMap((id) => videos(this.get(id))))].filter((id) => !needed.has(id))
  }

  async cleanup(ids: string[], mode: DeleteMode): Promise<void> {
    let failed = 0
    for (const id of ids) {
      const project = this.get(id)
      const notDeleted = await this.deleteClipFiles(id, this.clipRefs(project), mode)
      failed += notDeleted
      await removeTemp(project.folder).catch(() => {})
      await this.rescan(id)
      if (!notDeleted) this.change(id, () => ({ status: 'cleaned' }))
    }
    if (failed) throw new Error(failedMessage(failed))
  }

  async remove(id: string, mode: DeleteMode): Promise<void> {
    const project = this.get(id)
    const failed = await this.deleteClipFiles(id, this.clipRefs(project), mode)
    if (failed) {
      await this.rescan(id)
      throw new Error(t('{0}. Проєкт залишено у списку', failedMessage(failed)))
    }
    await removeTemp(project.folder).catch(() => {})
    // rmdir видаляє лише порожню папку, тож чужі файли в безпеці.
    if (project.ownsFolder) {
      const rest = await readdir(project.folder).catch(() => null)
      if (rest?.length === 0) await rmdir(project.folder).catch(() => {})
    }
    this.items = this.items.filter((p) => p.id !== id)
    this.save()
    this.deps.emit({ type: 'projectRemoved', id })
  }
}

const failedMessage = (count: number): string =>
  t('Не вдалося видалити файлів: {0}. Можливо, вони відкриті в іншій програмі', count)
