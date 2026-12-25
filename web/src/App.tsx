import { memo, useState, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type { CSSProperties } from 'react'
import { ActivityRail } from './components/ActivityRail'
import { BreadcrumbBar, DraftBanners } from './components/BreadcrumbBar'
import { CommandPalette } from './components/CommandPalette'
import { ConfirmDialogs, Toast } from './components/ConfirmDialogs'
import { PreferencesDialog } from './components/PreferencesDialog'
import { ShortcutsModal } from './components/ShortcutsModal'
import { ExportBundleModal } from './features/bundle/ExportBundleModal'
import { ImportBundleModal } from './features/bundle/ImportBundleModal'
import { ConflictModal } from './features/diff/ConflictModal'
import { HistoryModal } from './features/diff/HistoryModal'
import { InspectorPanel } from './components/InspectorPanel'
import { MountDialog } from './components/MountDialog'
import { Sidebar } from './components/Sidebar'
import { StageCanvas } from './components/StageCanvas'
import { StatusBar } from './components/StatusBar'
import { SignatureWatermark } from './components/SignatureWatermark'
import { TabBar } from './components/TabBar'
import { TooltipLayer } from './components/TooltipLayer'
import { parentPath, useWorkbench, useWorkbenchStore } from './store/workbenchStore'
import type { TreeTarget } from './types/ui'
import { parseOutline } from './features/outline/outlineParser'
import { documentStats, renderDocument } from './utils/document'
import { installShortcuts } from './utils/shortcuts'
import { fitPanelWidth, useViewportWidth } from './utils/panelLayout'

const StableSidebar = memo(Sidebar)
// Avoid a full Unicode word scan per key on large documents. Reuse the 120 ms preview delay.
const liveStatsLimit = 50_000

export function App() {
  const store = useWorkbenchStore()
  const tauri = useWorkbench(state => state.tauri)
  const ready = useWorkbench(state => state.ready)
  const startupError = useWorkbench(state => state.startupError)
  const compactPanel = useWorkbench(state => state.compactPanel)
  const zenMode = useWorkbench(state => state.zenMode)
  const closeCompactPanel = useWorkbench(state => state.closeCompactPanel)
  const viewport = useViewportWidth()
  const compact = viewport <= 760
  const drawer = compact && !zenMode ? compactPanel : null
  const shell = useRef<HTMLDivElement>(null)
  const drawerTrigger = useRef<HTMLElement | null>(null)
  const openedDrawer = useRef<typeof drawer>(null)
  const prefs = useWorkbench(state => state.prefs)
  const font = useWorkbench(state => state.uiPrefs.font)
  const modal = useWorkbench(state => state.modal)
  const roots = useWorkbench(state => state.roots)
  const tab = useWorkbench(state => state.tabs.find(item => item.id === state.activeDocId))
  const view = useWorkbench(state => state.view)
  const bootstrap = useWorkbench(state => state.bootstrap)
  const setModal = useWorkbench(state => state.setModal)
  const doc = tab?.document?.doc
  const text = tab?.text ?? ''
  const source = useMemo(() => ({ id: doc?.docId, view, text, kind: doc?.kind, ext: doc?.ext, readOnly: doc?.readOnly }),
    [doc?.docId, view, text, doc?.kind, doc?.ext, doc?.readOnly])
  const [deferred, setDeferred] = useState(source)
  useEffect(() => {
    if (source.id !== deferred.id || view !== deferred.view || view === 'read' || !tab?.dirty || tab.saving) { setDeferred(source); return }
    const timer = setTimeout(() => setDeferred(source), 120)
    return () => clearTimeout(timer)
  }, [source, deferred.id, deferred.view, view, tab?.dirty, tab?.saving])
  const preview = deferred.id === source.id && deferred.view === view && view !== 'read' && tab?.dirty && !tab.saving && deferred.readOnly === source.readOnly ? deferred : source
  const outlineVisible = prefs.inspectorTab === 'outline' && !zenMode && (compact ? drawer === 'inspector' : prefs.outlineOpen)
  const content = useMemo(() => view === 'edit' ? null : renderDocument(preview.text, preview.kind ?? 'markdown', {
    interactive: true, ext: preview.ext, readOnly: preview.readOnly,
    assetUrl: preview.id ? path => store.getState().assetUrl(preview.id!, path) : undefined,
  }), [preview, store, view])
  const headings = useMemo(() => content?.headings ?? (outlineVisible && preview.kind
    ? parseOutline(preview.text, preview.kind, preview.ext) : []), [content, outlineVisible, preview])
  const stats = useMemo(() => documentStats(preview.text), [preview.text])
  const liveStats = useMemo(() => text === preview.text || text.length > liveStatsLimit ? stats : documentStats(text), [text, preview.text, stats])
  useLayoutEffect(() => {
    const previous = openedDrawer.current
    openedDrawer.current = drawer
    if (drawer) {
      if (!previous) drawerTrigger.current ??= document.activeElement instanceof HTMLElement ? document.activeElement : null
      shell.current?.querySelector<HTMLElement>(`.${drawer} [data-drawer-close]`)?.focus()
    } else if (previous && !zenMode) {
      const trigger = drawerTrigger.current
      drawerTrigger.current = null
      if (trigger?.isConnected && trigger !== document.body) trigger.focus()
      else shell.current?.querySelector<HTMLElement>(previous === 'sidebar' ? '.rail-button' : '.inspector-toggle')?.focus()
    }
  }, [drawer, zenMode])
  useLayoutEffect(() => {
    if (zenMode && (document.activeElement === document.body ||
      document.activeElement?.closest('.rail, .sidebar, .inspector, .status-bar'))) {
      shell.current?.querySelector<HTMLElement>('#folio-zen-toggle')?.focus()
    }
  }, [zenMode])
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
  return <div className="workbench" ref={shell} data-zen={zenMode || undefined}
    data-compact-panel={compact ? compactPanel ?? undefined : undefined} data-sidebar={prefs.sidebarClosed ? 'closed' : 'open'}
    onClickCapture={event => {
      if (!compact || !(event.target instanceof Element)) return
      const trigger = event.target.closest<HTMLElement>('[data-drawer-trigger]')
      if (trigger && trigger.dataset.drawerTrigger !== drawer) drawerTrigger.current = trigger
    }}
    data-inspector={prefs.outlineOpen ? 'open' : 'closed'} data-font={font} data-font-size={prefs.fontSize} data-content-width={prefs.contentWidth}
    style={{
      '--sidebar-width': `${fitPanelWidth('sidebar', prefs.sidebarWidth, viewport)}px`,
      '--inspector-width': `${fitPanelWidth('inspector', prefs.inspectorWidth, viewport)}px`,
    } as CSSProperties}>
    <div className="window-overlay" data-tauri-drag-region />
    <ActivityRail />
    <StableSidebar newTarget={newTarget} compact={compact} />
    {drawer && <div className="drawer-scrim" aria-hidden="true" onClick={closeCompactPanel} />}
    <main className="work-area">
      <TabBar />
      <BreadcrumbBar tab={tab} />
      <DraftBanners />
      {ready ? <StageCanvas tab={tab} view={view} content={content} previewText={preview.text} newTarget={newTarget} /> :
        <section className="stage-empty">
          {startupError ? <div className="empty-content"><h1>无法打开工作区</h1><p role="alert">{startupError}</p>
            <button type="button" className="button" onClick={() => void bootstrap()}>重试连接</button></div> :
            <p role="status">正在打开工作区…</p>}
        </section>}
    </main>
    <InspectorPanel compact={compact} tab={tab} headings={headings} current={preview.text === text} stats={stats} />
    <StatusBar tab={tab} stats={liveStats} />
    <SignatureWatermark />
    {modal?.type === 'palette' && <CommandPalette close={close} newTarget={newTarget} />}
    {modal?.type === 'mount' && <MountDialog close={close} />}
    {modal?.type === 'bundle-export' && <ExportBundleModal selection={modal.selection} close={close} />}
    {modal?.type === 'bundle-import' && <ImportBundleModal close={close} />}
    {modal?.type === 'disk-version' && <ConflictModal key={modal.docId} docId={modal.docId} close={close} />}
    {modal?.type === 'history' && <HistoryModal key={modal.docId} docId={modal.docId} close={close} />}
    {modal?.type === 'prefs' && <PreferencesDialog close={close} />}
    {modal?.type === 'shortcuts' && <ShortcutsModal close={close} />}
    {modal && modal.type !== 'palette' && modal.type !== 'mount' && modal.type !== 'prefs' && modal.type !== 'disk-version' &&
      modal.type !== 'history' && modal.type !== 'shortcuts' && modal.type !== 'bundle-export' && modal.type !== 'bundle-import' &&
      <ConfirmDialogs key={modal.type} modal={modal} close={close} />}
    <Toast />
    <TooltipLayer />
  </div>
}
