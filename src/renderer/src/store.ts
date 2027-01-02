import { setLanguage, t } from '@shared/i18n'
import { create } from 'zustand'
import type { AiMemory, AiStatus, Analysis, AnalysisRun } from '@shared/ai'
import type { DownloadScope } from '@shared/forecast'
import type { AppEvent, Environment, LogLine, Project, QueueState, Settings, Source, TaskState, UpdateState } from '@shared/types'
import { parseYouTubeId, watchUrl } from '@shared/youtube'
import { api } from './lib/api'
import { CHANGELOG } from './changelog'
import { errorText } from './lib/format'

export interface Toast {
  id: number
  kind: 'success' | 'error' | 'info'
  message: string
}

export type ModalState =
  | { type: 'newProject' }
  | { type: 'settings' }
  | { type: 'cleanup'; projectIds: string[]; bulk: boolean }
  | { type: 'deleteProject'; projectId: string }
  | { type: 'clip'; projectId: string; sourceId: string; clipId: string }
  | { type: 'shift'; projectId: string; sourceId: string }
  | { type: 'download'; projectId: string; scope: DownloadScope }
  | { type: 'whatsNew' }
  | { type: 'aiMemory' }
  | {
      type: 'confirm'
      title: string
      body: string
      actions: { label: string; kind: 'primary' | 'secondary' | 'danger'; run: () => unknown }[]
    }

interface State {
  ready: boolean
  settings: Settings | null
  projects: Project[]
  selectedId: string | null
  queue: QueueState
  /** Ключ: progressKey(...), значення: 0–99. */
  progress: Record<string, number>
  logs: (LogLine & { id: number })[]
  environment: Environment | null
  update: UpdateState | null
  task: TaskState | null
  preview: { videoId: string; percent: number } | null
  /** Плеєр відкрито щонайбільше для одного відео, щоб звук не змішувався. */
  player: { sourceId: string; autoplay: boolean; request?: { start: number; end: number } } | null
  ai: AiStatus
  /** За videoId. null: розбору ще не було. */
  analyses: Record<string, Analysis | null>
  analysisRuns: Record<string, AnalysisRun>
  memory: AiMemory
  /** Відео, чию нарізку відкрито у «Перегляді й відборі». */
  openCut: string | null
  /** Те саме, але лише поки перегляд справді на екрані: панель унизу тоді інша. */
  reviewing: string | null
  /** Збільшується, коли таймкоди змінив інструмент, а не набір у полі: поле тоді перечитує текст. */
  timecodeRevision: Record<string, number>
  checking: boolean
  modal: ModalState | null
  toasts: Toast[]
}

const MAX_LOG_LINES = 2000
let nextId = 1

export const useStore = create<State>(() => ({
  ready: false,
  settings: null,
  projects: [],
  selectedId: null,
  queue: { activeProjectId: null, remaining: {} },
  progress: {},
  logs: [],
  environment: null,
  update: null,
  task: null,
  preview: null,
  player: null,
  ai: { accounts: [], main: null, second: null },
  analyses: {},
  analysisRuns: {},
  memory: { enabled: true, rules: [], examples: [] },
  openCut: null,
  reviewing: null,
  timecodeRevision: {},
  checking: false,
  modal: null,
  toasts: []
}))

const set = useStore.setState
const get = useStore.getState

export const progressKey = (projectId: string, sourceId: string, clipId: string): string => `${projectId}/${sourceId}/${clipId}`

export function dismissToast(id: number): void {
  set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))
}

export function toast(message: string, kind: Toast['kind'] = 'success'): void {
  const id = nextId++
  // Однакові повідомлення не накопичуємо.
  set((s) => ({ toasts: [...s.toasts.filter((t) => t.message !== message).slice(-3), { id, kind, message }] }))
  setTimeout(() => dismissToast(id), kind === 'error' ? 9000 : 3500)
}

/** Виконує дію та показує помилку як toast. Повертає true, якщо все вдалося. */
export async function attempt(action: () => Promise<unknown>, success?: string): Promise<boolean> {
  try {
    await action()
    if (success) toast(success)
    return true
  } catch (error) {
    toast(errorText(error), 'error')
    return false
  }
}

export const openModal = (modal: ModalState): void => set({ modal })
export const closeModal = (): void => set({ modal: null })
export const clearLogs = (): void => set({ logs: [] })

export function selectProject(id: string): void {
  set((s) => (s.selectedId === id ? {} : { selectedId: id, player: null }))
  void api.rescanProject(id).catch(() => {})
}

export const openPlayer = (sourceId: string): void => set({ player: { sourceId, autoplay: true } })

export async function loadAnalysis(videoId: string): Promise<void> {
  if (get().analyses[videoId] !== undefined) return
  const analysis = await api.getAnalysis(videoId)
  // Поки чекали на диск, розбір міг уже прийти подією.
  set((s) => (s.analyses[videoId] ? {} : { analyses: { ...s.analyses, [videoId]: analysis } }))
}

/** Посилання стає проєктом, і відео одразу відкривається у плеєрі. */
export function quickStart(url: string): Promise<boolean> {
  return attempt(async () => {
    const { projectId, sourceId } = await api.quickStart(url)
    selectProject(projectId)
    openPlayer(sourceId)
  })
}

export async function checkEnvironment(): Promise<void> {
  set({ checking: true })
  await attempt(async () => set({ environment: await api.checkEnvironment() }))
  set({ checking: false })
}

export async function updateSettings(patch: Partial<Settings>): Promise<void> {
  const previous = get().settings?.language
  const settings = await api.updateSettings(patch)
  setLanguage(settings.language)
  set({ settings })
  // Пояснення до програм складає main, тому після зміни мови просимо їх заново.
  if (settings.language !== previous) void checkEnvironment()
}

/** Поле таймкодів перечитає текст, який змінив не набір. */
const refreshTimecodes = (sourceId: string): void => set((s) => ({ timecodeRevision: { ...s.timecodeRevision, [sourceId]: (s.timecodeRevision[sourceId] ?? 0) + 1 } }))

/** Змінює таймкоди інструментом і оновлює текст у полі. */
export function editTimecodes(projectId: string, source: Source, edit: (text: string) => string): Promise<boolean> {
  return attempt(async () => {
    await api.updateSource(projectId, source.id, { timecodes: edit(source.timecodes) })
    refreshTimecodes(source.id)
  })
}

/** Додає всі посилання YouTube, знайдені в тексті з буфера обміну. */
export async function addLinks(text: string): Promise<void> {
  const ids = [...new Set(text.split(/\s+/).map(parseYouTubeId).filter((id) => id !== null))].slice(0, 10)
  if (!ids.length) return
  if (!get().selectedId && !(await quickStart(watchUrl(ids.shift()!)))) return
  const { selectedId } = get()
  if (!ids.length || !selectedId) return
  await attempt(async () => {
    for (const id of ids) await api.addSource(selectedId, watchUrl(id))
  }, ids.length === 1 ? t('Відео додано') : t('Додано відео: {0}', ids.length))
}

export function startDownloads(project: Project, mode: 'missing' | 'all'): Promise<boolean> {
  return attempt(async () => {
    const count = await api.startDownloads(project.id, mode)
    if (!count) toast(t('Немає кліпів для завантаження'), 'info')
  })
}

/** Єдина дія, після якої кліпи з нарізки починають качатися у вибраній якості. */
export function approveCut(projectId: string, sourceId: string): Promise<boolean> {
  return attempt(async () => {
    const count = await api.approveCut(projectId, sourceId)
    refreshTimecodes(sourceId)
    set({ openCut: null })
    toast(count ? t('Нарізку затверджено. Качаємо кліпів: {0}', count) : t('Усі кліпи цієї нарізки вже скачано'))
  })
}

function handleEvent(event: AppEvent): void {
  switch (event.type) {
    case 'project':
      set((s) => ({
        projects: s.projects.some((p) => p.id === event.project.id)
          ? s.projects.map((p) => (p.id === event.project.id ? event.project : p))
          : [event.project, ...s.projects]
      }))
      break
    case 'projectRemoved':
      set((s) => {
        const projects = s.projects.filter((p) => p.id !== event.id)
        return { projects, selectedId: s.selectedId === event.id ? (projects[0]?.id ?? null) : s.selectedId }
      })
      break
    case 'progress':
      set((s) => ({
        progress: { ...s.progress, [progressKey(event.projectId, event.sourceId, event.clipId)]: event.percent }
      }))
      break
    case 'queue':
      // Кожна зміна черги означає новий кліп, тож старий прогрес більше не потрібен.
      set({ queue: event.queue, progress: {} })
      break
    case 'task':
      set({ task: event.task })
      break
    case 'preview':
      set({ preview: { videoId: event.videoId, percent: event.percent } })
      break
    case 'analysis':
      set((s) => ({ analyses: { ...s.analyses, [event.analysis.videoId]: event.analysis } }))
      break
    case 'analysisRun':
      set((s) => ({ analysisRuns: { ...s.analysisRuns, [event.run.videoId]: event.run } }))
      break
    case 'memory':
      set({ memory: event.memory })
      break
    case 'update':
      set({ update: event.update })
      break
    case 'log':
      set((s) => {
        const logs = [...s.logs]
        for (const line of event.lines) {
          if (line.transient && logs.at(-1)?.transient) logs.pop()
          logs.push({ ...line, id: nextId++ })
        }
        return { logs: logs.slice(-MAX_LOG_LINES) }
      })
      break
    case 'toast':
      toast(event.message, event.kind)
      break
  }
}

export async function initialize(): Promise<void> {
  window.clipvault.onEvent(handleEvent)
  const { notice, analysisRuns, ...snapshot } = await api.getSnapshot()
  setLanguage(snapshot.settings.language)
  set({ ...snapshot, analysisRuns: Object.fromEntries(analysisRuns.map((run) => [run.videoId, run])), selectedId: snapshot.projects[0]?.id ?? null, ready: true })
  if (notice) toast(notice, 'info')
  if (snapshot.projects[0]) selectProject(snapshot.projects[0].id)
  void checkEnvironment()
  const version = snapshot.update.currentVersion
  const seen = localStorage.getItem('seenVersion')
  localStorage.setItem('seenVersion', version)
  // Після першого встановлення показувати нічого: для нового користувача все нове.
  if (seen !== version && snapshot.projects.length && CHANGELOG[0]?.version === version) openModal({ type: 'whatsNew' })
  // Файли могли видалити через Провідник, поки вікно було неактивним.
  window.addEventListener('focus', () => {
    const { selectedId } = get()
    if (selectedId) void api.rescanProject(selectedId).catch(() => {})
  })
}
