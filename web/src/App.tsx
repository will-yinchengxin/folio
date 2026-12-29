import { Component, lazy, memo, Suspense, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type { CSSProperties } from 'react'
import { ActivityRail } from './components/ActivityRail'
import { BreadcrumbBar, DraftBanners } from './components/BreadcrumbBar'
import { CommandPalette } from './components/CommandPalette'
import { ConfirmDialogs, Toast } from './components/ConfirmDialogs'
import { PreferencesDialog } from './components/PreferencesDialog'
import { ShortcutsModal } from './components/ShortcutsModal'
import { Dialog } from './components/Dialog'
import { ConflictModal } from './features/diff/ConflictModal'
import { HistoryModal } from './features/diff/HistoryModal'
import { InspectorPanel } from './components/InspectorPanel'
import { MountDialog } from './components/MountDialog'
import { Sidebar } from './components/Sidebar'
import { StageCanvas } from './components/StageCanvas'
import { StatusBar } from './components/StatusBar'
import { TabBar } from './components/TabBar'
import { TooltipLayer } from './components/TooltipLayer'
import { parentPath, useWorkbench, useWorkbenchStore } from './store/workbenchStore'
import type { ModalState, TreeTarget } from './types/ui'
import { DocumentPreview } from './components/DocumentPreview'
import { applyTheme, showMainWindow, type Runtime } from './api/runtime'
import { installShortcuts } from './utils/shortcuts'
import { fitPanelWidth, isCompactWorkspace, useViewportWidth } from './utils/panelLayout'

const StableSidebar = memo(Sidebar)
type BundleProps = { modal: Extract<ModalState, { type: 'bundle-export' | 'bundle-import' }>; close(): void }

class BundleDialog extends Component<BundleProps> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }

  // React.lazy caches rejected promises. Retry with fresh wrappers.
  private load = () => ({
    Export: lazy(async () => ({ default: (await import('./features/bundle/ExportBundleModal')).ExportBundleModal })),
    Import: lazy(async () => ({ default: (await import('./features/bundle/ImportBundleModal')).ImportBundleModal })),
  })
  private dialogs = this.load()

  render() {
    const { modal, close } = this.props
    if (this.state.failed) return <Dialog title="Folio 分享包" close={close}>
      <p className="dialog-body" role="alert">分享工具加载失败，请重试或关闭此窗口。</p>
      <footer className="dialog-actions">
        <button className="button" onClick={() => { this.dialogs = this.load(); this.setState({ failed: false }) }}>重试</button>
      </footer>
    </Dialog>
    const { Export, Import } = this.dialogs
    return <Suspense fallback={<Dialog title="Folio 分享包" close={close}>
      <p className="dialog-body" role="status">正在打开分享工具…</p>
    </Dialog>}>
      {modal.type === 'bundle-export' ? <Export selection={modal.selection} close={close} /> : <Import close={close} />}
    </Suspense>
  }
}

export function App({ runtime }: { runtime?: Runtime } = {}) {
  const store = useWorkbenchStore()
  const tauri = useWorkbench(state => state.tauri)
  const ready = useWorkbench(state => state.ready)
  const startupError = useWorkbench(state => state.startupError)
  const compactPanel = useWorkbench(state => state.compactPanel)
  const zenMode = useWorkbench(state => state.zenMode)
  const closeCompactPanel = useWorkbench(state => state.closeCompactPanel)
  const viewport = useViewportWidth()
  const compact = isCompactWorkspace(viewport)
  const drawer = compact && !zenMode ? compactPanel : null
  const shell = useRef<HTMLDivElement>(null)
  const drawerTrigger = useRef<HTMLElement | null>(null)
  const openedDrawer = useRef<typeof drawer>(null)
  const prefs = useWorkbench(state => state.prefs)
  const font = useWorkbench(state => state.uiPrefs.font)
  const modal = useWorkbench(state => state.modal)
  const roots = useWorkbench(state => state.roots)
  const doc = useWorkbench(state => state.tabs.find(item => item.id === state.activeDocId)?.document?.doc)
  const bootstrap = useWorkbench(state => state.bootstrap)
  const setModal = useWorkbench(state => state.setModal)
  const sidebarVisible = !zenMode && (compact ? drawer === 'sidebar' : !prefs.sidebarClosed)
  const inspectorVisible = !zenMode && (compact ? drawer === 'inspector' : prefs.outlineOpen)
  const outlineVisible = prefs.inspectorTab === 'outline' && inspectorVisible
  useLayoutEffect(() => {
    const previous = openedDrawer.current
    openedDrawer.current = drawer
    if (drawer) {
      if (!previous) drawerTrigger.current ??= document.activeElement instanceof HTMLElement ? document.activeElement : null
      shell.current?.querySelector<HTMLElement>(`.${drawer} [data-drawer-close]`)?.focus()
    } else if (previous && !zenMode) {
      const trigger = drawerTrigger.current
      drawerTrigger.current = null
      if (trigger?.isConnected && trigger !== document.body && !trigger.closest('[inert], [hidden]')) trigger.focus()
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
  useEffect(() => {
    const title = doc?.name ? `${doc.name} · Folio` : 'Folio'
    const printing = shell.current?.querySelector<HTMLElement>(':scope > .print-only')
    if (printing) printing.dataset.restoreTitle = title
    else document.title = title
  }, [doc?.name])
  useLayoutEffect(() => {
    const media = window.matchMedia?.('(prefers-color-scheme: dark)')
    const update = () => applyTheme(ready ? prefs.theme : undefined, media?.matches)
    update()
    document.documentElement.dataset.tauri = String(tauri)
    media?.addEventListener('change', update)
    return () => media?.removeEventListener('change', update)
  }, [prefs.theme, ready, tauri])
  useEffect(() => {
    if (runtime) return showMainWindow(runtime)
  }, [runtime])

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
    <ActivityRail sidebarVisible={sidebarVisible} />
    <StableSidebar newTarget={newTarget} compact={compact} />
    {drawer && <div className="drawer-scrim" aria-hidden="true" onClick={closeCompactPanel} />}
    <DocumentPreview outlineVisible={outlineVisible}>
    <main className="work-area" inert={!!drawer}>
      <TabBar inspectorOpen={inspectorVisible} />
      <BreadcrumbBar />
      <DraftBanners />
      {ready ? <StageCanvas newTarget={newTarget} /> :
        <section className="stage-empty">
          {startupError ? <div className="empty-content"><h1>无法打开工作区</h1><p role="alert">{startupError}</p>
            <button type="button" className="button" onClick={() => void bootstrap()}>重试连接</button></div> :
            <p role="status">正在打开工作区…</p>}
        </section>}
    </main>
    <InspectorPanel compact={compact} />
    <StatusBar drawerOpen={!!drawer} />
    </DocumentPreview>
    {modal?.type === 'palette' && <CommandPalette close={close} newTarget={newTarget} />}
    {modal?.type === 'mount' && <MountDialog close={close} />}
    {(modal?.type === 'bundle-export' || modal?.type === 'bundle-import') &&
      <BundleDialog key={modal.type} modal={modal} close={close} />}
    {modal?.type === 'disk-version' && <ConflictModal key={modal.docId} docId={modal.docId} close={close} />}
    {modal?.type === 'history' && <HistoryModal key={modal.docId} docId={modal.docId} close={close} />}
    {modal?.type === 'prefs' && <PreferencesDialog close={close} />}
    {modal?.type === 'shortcuts' && <ShortcutsModal close={close} />}
    {modal && modal.type !== 'palette' && modal.type !== 'mount' && modal.type !== 'prefs' && modal.type !== 'disk-version' &&
      modal.type !== 'history' && modal.type !== 'shortcuts' && modal.type !== 'bundle-export' && modal.type !== 'bundle-import' &&
      <ConfirmDialogs key={modal.type} modal={modal} close={close} />}
    <Toast inert={!!drawer} />
    <TooltipLayer />
  </div>
}
