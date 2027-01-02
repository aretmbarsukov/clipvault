import { useEffect, type ReactNode } from 'react'
import { LogPanel } from './components/LogPanel'
import { Modals } from './components/Modals'
import { ProjectView } from './components/ProjectView'
import { Sidebar } from './components/Sidebar'
import { Toasts } from './components/Toasts'
import { Welcome } from './components/Welcome'
import { addLinks, openModal, startDownloads, useStore } from './store'

function useShortcuts(): void {
  useEffect(() => {
    const onPaste = (event: ClipboardEvent): void => {
      const typing = event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement
      if (!typing && !useStore.getState().modal) void addLinks(event.clipboardData?.getData('text/plain') ?? '')
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [])
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const { modal, projects, selectedId, queue, reviewing } = useStore.getState()
      if (!event.ctrlKey || event.altKey || event.shiftKey || event.repeat || modal) return
      // code, а не key: скорочення мають працювати і в українській розкладці.
      if (event.code === 'KeyN') {
        event.preventDefault()
        openModal({ type: 'newProject' })
      } else if (event.code === 'Enter' || event.code === 'NumpadEnter') {
        event.preventDefault()
        const project = projects.find((p) => p.id === selectedId)
        if (!project || queue.remaining[project.id]) return
        // Під час перегляду внизу інша головна кнопка, і скорочення натискає саме її.
        if (reviewing) openModal({ type: 'download', projectId: project.id, scope: { kind: 'cut', sourceId: reviewing } })
        else void startDownloads(project, 'missing')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
}

export function App(): ReactNode {
  const ready = useStore((s) => s.ready)
  const project = useStore((s) => s.projects.find((p) => p.id === s.selectedId))
  const language = useStore((s) => s.settings?.language)
  useShortcuts()
  useEffect(() => void (document.documentElement.lang = language ?? 'uk'), [language])
  if (!ready) return null
  return (
    // Нова мова перемальовує весь інтерфейс, бо t() не є частиною стану React.
    <div key={language} className="flex h-full">
      <Sidebar />
      <main className="flex min-w-0 flex-1 flex-col">
        {/* Місце для системних кнопок вікна, за яке його також можна перетягувати. */}
        <div className="drag h-9 shrink-0" />
        {project ? <ProjectView key={project.id} project={project} /> : <Welcome />}
        <LogPanel />
      </main>
      <Modals />
      <Toasts />
    </div>
  )
}
