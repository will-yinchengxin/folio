import { ArrowLeft, ArrowRight, BookOpen, Columns2, FileText, PanelRight, Pencil, X, Star, MoreHorizontal } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { documentName, errorMessage, parentPath, useWorkbench } from '../store/workbenchStore'
import { downloadHtml, printPdf } from '../utils/export'
import { copyText } from '../utils/clipboard'

const views = [
  { mode: 'read', label: '阅读', icon: BookOpen, key: '1' },
  { mode: 'edit', label: '编辑', icon: Pencil, key: '2' },
  { mode: 'split', label: '分栏', icon: Columns2, key: '3' },
] as const
export function TabBar() {
  const tauri = useWorkbench(state => state.tauri)
  const tabs = useWorkbench(state => state.tabs)
  const active = useWorkbench(state => state.activeDocId)
  const historyIndex = useWorkbench(state => state.historyIndex)
  const historyLength = useWorkbench(state => state.history.length)
  const navigate = useWorkbench(state => state.navigate)
  const openDoc = useWorkbench(state => state.openDoc)
  const closeTab = useWorkbench(state => state.closeTab)
  const view = useWorkbench(state => state.view)
  const setView = useWorkbench(state => state.setView)
  const inspectorOpen = useWorkbench(state => state.prefs.outlineOpen)
  const togglePanel = useWorkbench(state => state.togglePanel)
  const tab = tabs.find(item => item.id === active)
  const doc = tab?.document?.doc
  const stars = useWorkbench(state => state.stars)
  const toggleStar = useWorkbench(state => state.toggleStar)
  const setModal = useWorkbench(state => state.setModal)
  const readImage = useWorkbench(state => state.readImage)
  const notify = useWorkbench(state => state.notify)
  const reveal = useWorkbench(state => state.reveal)
  const save = useWorkbench(state => state.save)
  const focusAfterClose = useRef(false)
  const activeIndex = tabs.findIndex(tab => tab.id === active)
  useEffect(() => {
    if (!focusAfterClose.current) return
    focusAfterClose.current = false
    document.getElementById(`folio-tab-${activeIndex}`)?.focus()
  }, [active, activeIndex])
  return <div className="tab-bar">
    {tauri && <div className="traffic-light-inset" data-tauri-drag-region aria-hidden="true" />}
    <div className="history-actions toolbar" aria-label="文档历史">
      <button type="button" className="icon-button" title="后退 · ⌘[" aria-label="后退" disabled={historyIndex < (active ? 1 : 0)} onClick={() => navigate(-1)}><ArrowLeft /></button>
      <button type="button" className="icon-button" title="前进 · ⌘]" aria-label="前进" disabled={!active || historyIndex >= historyLength - 1} onClick={() => navigate(1)}><ArrowRight /></button>
    </div>
    <div className="tabs-scroll" data-tauri-drag-region={tauri ? '' : undefined} role="tablist" aria-label="打开的文档">
      {tabs.map((tab, index) => {
        const name = documentName(tab)
        const selected = tab.id === active
        return <div key={tab.id} className={`document-tab ${selected ? 'active' : ''}`}>
          <button
            type="button" role="tab" id={`folio-tab-${index}`} aria-selected={selected} aria-controls="folio-canvas"
            tabIndex={selected ? 0 : -1} className="tab-label" title={tab.document?.doc.relPath ?? name}
            onClick={() => void openDoc(tab.id)}
            onFocus={event => { if (selected) event.currentTarget.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }) }}
            onKeyDown={event => {
              const offset = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
              if (!offset) return
              event.preventDefault()
              const next = (index + offset + tabs.length) % tabs.length
              void openDoc(tabs[next].id)
              document.getElementById(`folio-tab-${next}`)?.focus()
            }}>
            <FileText /><span className="truncate">{name}</span>
          </button>
          <button type="button" className={`icon-button tab-close ${tab.dirty ? 'dirty' : ''}`}
            title={tab.dirty ? '关闭标签页，保留草稿' : '关闭标签页'} aria-label={`关闭 ${name}`}
            onClick={() => { if (selected && !tab.saving) focusAfterClose.current = true; closeTab(tab.id) }}><X />{tab.dirty && <span className="dirty-dot" />}</button>
        </div>
      })}
    </div>
    <div className="tab-tools toolbar">
      <div className="segmented view-switch" aria-label="文档视图">
        {views.map(({ mode, label, icon: Icon, key }) => <button key={mode} type="button" aria-label={label}
          title={`${label} · ⌘${key}`} aria-pressed={view === mode} disabled={!active} onClick={() => setView(mode)}><Icon /><span>{label}</span></button>)}
      </div>
      {tab && doc && <button type="button" className="icon-button star-toggle" aria-label="收藏" title="收藏" aria-pressed={stars.includes(tab.id)} onClick={() => toggleStar(tab.id)}><Star /></button>}
      <button type="button" className="icon-button inspector-toggle" aria-label="切换检查器" aria-pressed={inspectorOpen}
        title="切换检查器 · ⌘\\" onClick={() => togglePanel('inspector')}><PanelRight /></button>
      {tab && doc && <details className="more-menu"><summary className="icon-button" title="更多" aria-label="更多"><MoreHorizontal /></summary><div className="more-popup">
        <button type="button" onClick={() => setModal({ type: 'history', docId: tab.id })}>历史快照</button>
        <button type="button" onClick={() => void downloadHtml(documentName(tab), tab.text, doc.kind, path => readImage(tab.id, path)).catch(error => notify(errorMessage(error)))}>导出 HTML</button>
        <button type="button" onClick={printPdf}>打印或保存 PDF</button>
        <button type="button" onClick={() => void copyText(tab.text, notify)}>复制全文</button>
        <button type="button" disabled={!tab.dirty || tab.saving || doc.readOnly} onClick={() => void save(tab.id)}>保存</button>
        <button type="button" onClick={() => void reveal({ rootId: doc.rootId, folderPath: parentPath(doc.relPath), docId: tab.id, name: documentName(tab) }).catch(error => notify(errorMessage(error)))}>在文件管理器中显示</button>
      </div></details>}
    </div>
  </div>
}
