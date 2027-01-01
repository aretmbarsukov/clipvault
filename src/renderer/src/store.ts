import { create } from 'zustand'
import type { AppEvent, Environment, LogLine, Project, QueueState, Settings, UpdateState } from '@shared/types'
import { api } from './lib/api'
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
  set({ selectedId: id })
  void api.rescanProject(id).catch(() => {})
}

export async function checkEnvironment(): Promise<void> {
  set({ checking: true })
  await attempt(async () => set({ environment: await api.checkEnvironment() }))
  set({ checking: false })
}

export async function updateSettings(patch: Partial<Settings>): Promise<void> {
  set({ settings: await api.updateSettings(patch) })
}

export async function startDownloads(project: Project, mode: 'missing' | 'all'): Promise<void> {
  await attempt(async () => {
    const count = await api.startDownloads(project.id, mode)
    if (!count) toast('Немає кліпів для завантаження', 'info')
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
  const { notice, ...snapshot } = await api.getSnapshot()
  set({ ...snapshot, selectedId: snapshot.projects[0]?.id ?? null, ready: true })
  if (notice) toast(notice, 'info')
  if (snapshot.projects[0]) selectProject(snapshot.projects[0].id)
  void checkEnvironment()
  // Файли могли видалити через Провідник, поки вікно було неактивним.
  window.addEventListener('focus', () => {
    const { selectedId } = get()
    if (selectedId) void api.rescanProject(selectedId).catch(() => {})
  })
}
