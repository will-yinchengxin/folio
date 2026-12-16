import { memo, useState, useEffect, useMemo } from 'react'
import type { CSSProperties } from 'react'
import { ActivityRail } from './components/ActivityRail'
import { BreadcrumbBar } from './components/BreadcrumbBar'
import { CommandPalette } from './components/CommandPalette'
import { ConfirmDialogs, PreferencesDialog, Toast } from './components/ConfirmDialogs'
import { ConflictModal } from './features/diff/ConflictModal'
import { HistoryModal } from './features/diff/HistoryModal'
import { InspectorPanel } from './components/InspectorPanel'
import { MountDialog } from './components/MountDialog'
import { Sidebar } from './components/Sidebar'
import { StageCanvas } from './components/StageCanvas'
import { StatusBar } from './components/StatusBar'
import { TabBar } from './components/TabBar'
import { parentPath, useWorkbench, useWorkbenchStore } from './store/workbenchStore'
import type { TreeTarget } from './types/ui'
import { documentStats, renderDocument } from './utils/document'
import { installShortcuts } from './utils/shortcuts'

const StableSidebar = memo(Sidebar)

export function App() {
  const store = useWorkbenchStore()
  const tauri = useWorkbench(state => state.tauri)
  const ready = useWorkbench(state => state.ready)
  const startupError = useWorkbench(state => state.startupError)
  const compactPanel = useWorkbench(state => state.compactPanel)
  const prefs = useWorkbench(state => state.prefs)
  const modal = useWorkbench(state => state.modal)
  const roots = useWorkbench(state => state.roots)
  const tab = useWorkbench(state => state.tabs.find(item => item.id === state.activeDocId))
  const view = useWorkbench(state => state.view)
  const bootstrap = useWorkbench(state => state.bootstrap)
  const setModal = useWorkbench(state => state.setModal)
  const doc = tab?.document?.doc
  const text = tab?.text ?? ''
  const source = useMemo(() => ({ id: doc?.docId, text, kind: doc?.kind, ext: doc?.ext, readOnly: doc?.readOnly }),
    [doc?.docId, text, doc?.kind, doc?.ext, doc?.readOnly])
  const [deferred, setDeferred] = useState(source)
  useEffect(() => {
    if (source.id !== deferred.id || view === 'read' || !tab?.dirty || tab.saving) { setDeferred(source); return }
    const timer = setTimeout(() => setDeferred(source), 120)
    return () => clearTimeout(timer)
  }, [source, deferred.id, view, tab?.dirty, tab?.saving])
  const preview = deferred.id === source.id && view !== 'read' && tab?.dirty && !tab.saving && deferred.readOnly === source.readOnly ? deferred : source
  const content = useMemo(() => renderDocument(preview.text, preview.kind ?? 'markdown', {
    interactive: true, ext: preview.ext, readOnly: preview.readOnly,
    assetUrl: preview.id ? path => store.getState().assetUrl(preview.id!, path) : undefined,
  }), [preview, store])
  const stats = useMemo(() => documentStats(preview.text), [preview.text])
  const writable = roots.find(root => root.exists && !root.readOnly && root.id === doc?.rootId) ??
    roots.find(root => root.exists && !root.readOnly)
  const newTarget = useMemo<TreeTarget | null>(() => writable ? {
    rootId: writable.id, name: writable.name,
    folderPath: writable.id === doc?.rootId ? parentPath(doc.relPath) : '',
  } : null, [writable, doc?.rootId, doc?.relPath])

  useEffect(() => installShortcuts(store), [store])
  useEffect(() => { document.title = doc?.name ? `${doc.name} · Folio` : 'Folio' }, [doc?.name])
  useEffect(() => {
    const media = window.matchMedia?.('(prefers-color-scheme: dark)')
    const apply = () => { document.documentElement.dataset.theme = prefs.theme === 'auto' ? (media?.matches ? 'graphite' : 'native') : prefs.theme }
    apply()
    document.documentElement.dataset.tauri = String(tauri)
    media?.addEventListener('change', apply)
    return () => media?.removeEventListener('change', apply)
  }, [prefs.theme, tauri])

  const close = () => { if (store.getState().modal === modal) setModal(null) }
  return <div className="workbench" data-compact-panel={compactPanel ?? undefined} data-sidebar={prefs.sidebarClosed ? 'closed' : 'open'}
    data-inspector={prefs.outlineOpen ? 'open' : 'closed'} data-font-size={prefs.fontSize} data-content-width={prefs.contentWidth}
    style={{ '--sidebar-width': `${prefs.sidebarWidth}px`, '--inspector-width': `${prefs.inspectorWidth}px` } as CSSProperties}>
    <div className="window-overlay" data-tauri-drag-region />
    <ActivityRail />
    <StableSidebar newTarget={newTarget} />
    <main className="work-area">
      <TabBar />
      <BreadcrumbBar tab={tab} />
      {ready ? <StageCanvas tab={tab} view={view} content={content} previewText={preview.text} newTarget={newTarget} /> :
        <section className="stage-empty">
          {startupError ? <div className="empty-content"><h1>无法打开工作区</h1><p role="alert">{startupError}</p>
            <button type="button" className="button" onClick={() => void bootstrap()}>重试连接</button></div> :
            <p role="status">正在打开工作区…</p>}
        </section>}
    </main>
    <InspectorPanel tab={tab} headings={content.headings} current={preview.text === text} stats={stats} />
    <StatusBar tab={tab} stats={stats} />
    {modal?.type === 'palette' && <CommandPalette close={close} newTarget={newTarget} />}
    {modal?.type === 'mount' && <MountDialog close={close} />}
    {modal?.type === 'disk-version' && <ConflictModal key={modal.docId} docId={modal.docId} close={close} />}
    {modal?.type === 'history' && <HistoryModal key={modal.docId} docId={modal.docId} close={close} />}
    {modal?.type === 'prefs' && <PreferencesDialog close={close} />}
    {modal && modal.type !== 'palette' && modal.type !== 'mount' && modal.type !== 'prefs' && modal.type !== 'disk-version' && modal.type !== 'history' && <ConfirmDialogs key={modal.type} modal={modal} close={close} />}
    <Toast />
  </div>
}
