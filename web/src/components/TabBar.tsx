import { ArrowLeft, ArrowRight, BookOpen, Columns2, FileText, PanelRight, Pencil, X, Star, MoreHorizontal, Focus, ChevronDown, Pin } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { documentName, errorMessage, idPath, parentPath, useWorkbench, useWorkbenchStore } from '../store/workbenchStore'
import { downloadHtml, printPdf, shareActions } from '../utils/export'
import { copyText } from '../utils/clipboard'
import { TabPopup, type TabPopupAnchor } from './TabPopup'

const views = [
  { mode: 'read', label: '阅读', icon: BookOpen, key: '1' },
  { mode: 'edit', label: '编辑', icon: Pencil, key: '2' },
  { mode: 'split', label: '分栏', icon: Columns2, key: '3' },
] as const

type TabBarMenu =
  | (TabPopupAnchor & { kind: 'tab'; id: string })
  | (TabPopupAnchor & { kind: 'overflow' })
  | (TabPopupAnchor & { kind: 'more'; docId: string })

export function TabBar() {
  const store = useWorkbenchStore()
  const [menu, setMenu] = useState<TabBarMenu | null>(null)
  const tauri = useWorkbench(state => state.tauri)
  const tabs = useWorkbench(state => state.tabs)
  const active = useWorkbench(state => state.activeDocId)
  const historyIndex = useWorkbench(state => state.historyIndex)
  const historyLength = useWorkbench(state => state.history.length)
  const navigate = useWorkbench(state => state.navigate)
  const openDoc = useWorkbench(state => state.openDoc)
  const requestCloseTab = useWorkbench(state => state.requestCloseTab)
  const view = useWorkbench(state => state.view)
  const zenMode = useWorkbench(state => state.zenMode)
  const toggleZenMode = useWorkbench(state => state.toggleZenMode)
  const setView = useWorkbench(state => state.setView)
  const nextView = views[(views.findIndex(item => item.mode === view) + 1) % views.length]
  const CurrentView = views.find(item => item.mode === view)!.icon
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
  const focusTab = useRef(false)
  const activeIndex = tabs.findIndex(tab => tab.id === active)
  useEffect(() => {
    if (!focusTab.current) return
    focusTab.current = false
    const target = document.getElementById(`folio-tab-${activeIndex}`) ??
      document.querySelector<HTMLElement>('.empty-actions button')
    target?.focus()
  }, [active, activeIndex, tabs.length])
  const staleMoreMenu = menu?.kind === 'more' && (!tab || !doc || menu.docId !== tab.id)
  useEffect(() => {
    if (staleMoreMenu) setMenu(null)
  }, [staleMoreMenu])
  const menuTab = menu?.kind === 'tab' ? tabs.find(item => item.id === menu.id) : undefined
  const closeMenu = (restoreFocus = false) => {
    setMenu(null)
    if (restoreFocus && menu?.trigger.isConnected) menu.trigger.focus()
  }
  function closeOne(id: string) {
    const current = store.getState().tabs.find(item => item.id === id)
    if (id === active && !current?.dirty && !current?.inline && !current?.saving) focusTab.current = true
    requestCloseTab(id)
  }
  return <div className="tab-bar">
    {tauri && <div className="traffic-light-inset" data-tauri-drag-region aria-hidden="true" />}
    <div className="history-actions toolbar" aria-label="文档历史">
      <button type="button" className="icon-button" data-tooltip="后退" data-tooltip-shortcut="⌘[" aria-label="后退" disabled={historyIndex < (active ? 1 : 0)} onClick={() => navigate(-1)}><ArrowLeft /></button>
      <button type="button" className="icon-button" data-tooltip="前进" data-tooltip-shortcut="⌘]" aria-label="前进" disabled={!active || historyIndex >= historyLength - 1} onClick={() => navigate(1)}><ArrowRight /></button>
    </div>
    <div className="tabs-scroll" data-tauri-drag-region={tauri ? '' : undefined} role="tablist" aria-label="打开的文档">
      {tabs.map((tab, index) => {
        const name = documentName(tab)
        const selected = tab.id === active
        return <div key={tab.id} className={`document-tab ${selected ? 'active' : ''}`}
          onContextMenu={event => {
            event.preventDefault()
            const trigger = event.currentTarget.querySelector<HTMLButtonElement>('.tab-label')!
            setMenu({ kind: 'tab', id: tab.id, trigger, point: { x: event.clientX, y: event.clientY } })
          }}>
          <button
            type="button" role="tab" id={`folio-tab-${index}`} aria-selected={selected} aria-controls="folio-canvas"
            tabIndex={selected ? 0 : -1} className="tab-label" title={tab.document?.doc.relPath ?? name}
            onClick={() => void openDoc(tab.id)}
            onFocus={event => { if (selected) event.currentTarget.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }) }}
            onKeyDown={event => {
              if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                event.preventDefault()
                setMenu({ kind: 'tab', id: tab.id, trigger: event.currentTarget })
                return
              }
              const offset = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
              if (!offset) return
              event.preventDefault()
              const next = (index + offset + tabs.length) % tabs.length
              void openDoc(tabs[next].id)
              document.getElementById(`folio-tab-${next}`)?.focus()
            }}>
            {tab.pinned ? <Pin aria-label="已固定" /> : <FileText />}<span className="truncate">{name}</span>
          </button>
          <button type="button" className="icon-button tab-menu-trigger" tabIndex={selected ? 0 : -1}
            data-tooltip="标签页操作" aria-label={`标签页操作 ${name}`} aria-haspopup="menu" aria-expanded={menu?.kind === 'tab' && menu.id === tab.id}
            onClick={event => setMenu(menu?.kind === 'tab' && menu.id === tab.id ? null : { kind: 'tab', id: tab.id, trigger: event.currentTarget })}><MoreHorizontal /></button>
          <button type="button" className={`icon-button tab-close ${tab.dirty ? 'dirty' : ''}`}
            data-tooltip={tab.dirty ? '关闭标签页，保留草稿' : '关闭标签页'} data-tooltip-shortcut={selected ? '⌘W' : undefined} aria-label={`关闭 ${name}`}
            onClick={() => closeOne(tab.id)}><X />{tab.dirty && <span className="dirty-dot" />}</button>
        </div>
      })}
    </div>
    {!!tabs.length && <button type="button" className="icon-button tab-overflow" data-tooltip="所有已打开标签" aria-label="所有已打开标签"
      aria-haspopup="menu" aria-expanded={menu?.kind === 'overflow'}
      onClick={event => setMenu(menu?.kind === 'overflow' ? null : { kind: 'overflow', trigger: event.currentTarget })}><ChevronDown /></button>}
    <div className="tab-tools toolbar">
      <div className="segmented view-switch" aria-label="文档视图">
        {views.map(({ mode, label, icon: Icon, key }) => <button key={mode} type="button" aria-label={label}
          data-tooltip={label} data-tooltip-shortcut={`⌘${key}`} aria-pressed={view === mode} disabled={!active} onClick={() => setView(mode)}><Icon /><span>{label}</span></button>)}
      </div>
      <button className="icon-button compact-view" type="button" disabled={!active}
        aria-label={`切换视图至${nextView.label}`} data-tooltip={`切换至${nextView.label}`} data-tooltip-shortcut={`⌘${nextView.key}`} onClick={() => setView(nextView.mode)}><CurrentView /></button>
      {tab && doc && <button type="button" className="icon-button star-toggle" aria-label="收藏" data-tooltip={stars.includes(tab.id) ? '取消收藏' : '收藏'} aria-pressed={stars.includes(tab.id)} onClick={() => toggleStar(tab.id)}><Star /></button>}
      {!zenMode && <button type="button" className="icon-button inspector-toggle" data-drawer-trigger="inspector"
        aria-label="切换检查器" aria-pressed={inspectorOpen} data-tooltip="切换检查器" data-tooltip-shortcut="⌘\"
        onClick={() => togglePanel('inspector')}><PanelRight /></button>}
      <button id="folio-zen-toggle" type="button" className="icon-button zen-toggle" aria-pressed={zenMode}
        aria-label={zenMode ? '退出专注模式' : '切换专注模式'} data-tooltip={zenMode ? '退出专注模式' : '切换专注模式'} data-tooltip-shortcut={zenMode ? 'Esc' : '⌘⇧F'}
        onClick={toggleZenMode}><Focus />{zenMode && <span>退出专注模式 <kbd>Esc</kbd></span>}</button>
      {tab && doc && <button type="button" className="icon-button more-menu-trigger" data-tooltip="更多操作"
        aria-label="更多" aria-haspopup="menu" aria-expanded={menu?.kind === 'more' && !staleMoreMenu}
        onClick={event => setMenu(menu?.kind === 'more' ? null : { kind: 'more', docId: tab.id, trigger: event.currentTarget, align: 'right' })}><MoreHorizontal /></button>}
    </div>
    {menu?.kind === 'more' && !staleMoreMenu && tab && doc && menu.trigger.isConnected && <TabPopup anchor={menu} label="更多操作" close={closeMenu}>
      <button type="button" role="menuitem" onClick={() => {
        closeMenu(false)
        setModal({ type: 'history', docId: tab.id })
      }}>历史快照</button>
      {shareActions(tab, store.getState()).map(action => <button key={action.label} type="button" role="menuitem" onClick={() => {
        closeMenu(true)
        void action.run().catch(error => notify(errorMessage(error)))
      }}>{action.label}</button>)}
      <button type="button" role="menuitem" onClick={() => {
        closeMenu(true)
        void downloadHtml(documentName(tab), tab.text, doc.kind, path => readImage(tab.id, path), doc.ext).catch(error => notify(errorMessage(error)))
      }}>导出 HTML</button>
      <button type="button" role="menuitem" onClick={() => {
        // Commit the close before the browser opens the blocking print dialog.
        flushSync(() => closeMenu(true))
        printPdf()
      }}>打印或保存 PDF</button>
      <button type="button" role="menuitem" onClick={() => {
        closeMenu(true)
        void copyText(tab.text, notify)
      }}>复制全文</button>
      <button type="button" role="menuitem" disabled={!tab.dirty || tab.saving || doc.readOnly} onClick={() => {
        closeMenu(true)
        void save(tab.id)
      }}>保存</button>
      <button type="button" role="menuitem" onClick={() => {
        closeMenu(true)
        void reveal({ rootId: doc.rootId, folderPath: parentPath(doc.relPath), docId: tab.id, name: documentName(tab) }).catch(error => notify(errorMessage(error)))
      }}>在文件管理器中显示</button>
    </TabPopup>}
    {menu?.trigger.isConnected && (menu.kind === 'overflow' || menuTab) && <TabPopup anchor={menu} label={menuTab ? '标签页操作' : '所有已打开标签'} close={closeMenu}>
      {menuTab ? (() => {
        const { id, pinned } = menuTab
        const path = menuTab.document?.doc.relPath ?? idPath(id)
        const actions = store.getState()
        const closeMany = (scope: Parameters<typeof actions.closeTabs>[1]) => {
          actions.closeTabs(id, scope)
          const next = store.getState()
          focusTab.current = next.activeDocId !== active || !next.tabs.some(item => item.id === id)
        }
        const item = (label: string, run: () => void) => <button type="button" role="menuitem" onClick={() => {
          closeMenu(true)
          run()
        }}>{label}</button>
        return <>
          {item(pinned ? '取消固定' : '固定标签', () => actions.togglePin(id))}
          {item('关闭当前标签', () => closeOne(id))}
          {item('关闭其他标签', () => closeMany('others'))}
          {item('关闭右侧标签', () => closeMany('right'))}
          {item('关闭全部已保存标签', () => closeMany('saved'))}
          <div role="separator" />
          {item('在文件树中定位', () => {
            actions.setZenMode(false)
            actions.focusFolder({ rootId: menuTab.document?.doc.rootId ?? id.split(':')[0], folderPath: parentPath(path), docId: id })
          })}
          {item('复制相对路径', () => void copyText(path, notify))}
          {item('复制双链', () => void copyText(`[[${path}]]`, notify))}
        </>
      })() : tabs.map(item => <button key={item.id} type="button" role="menuitem" aria-current={item.id === active || undefined}
        title={item.document?.doc.relPath ?? idPath(item.id)} onClick={() => {
          closeMenu(true)
          focusTab.current = item.id !== active
          void openDoc(item.id)
        }}>
        {item.pinned ? <Pin aria-label="已固定" /> : <FileText />}
        <span className="truncate">{documentName(item)}</span>
        {item.dirty && <span className="overflow-dirty" aria-label="未保存" />}
      </button>)}
    </TabPopup>}
  </div>
}
