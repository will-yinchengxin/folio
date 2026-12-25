import { ChevronRight, FileCode2, FileText, Folder, FolderOpen, HardDrive, Lock, MoreHorizontal, Search, Star, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { TabPopup, type TabPopupAnchor } from './TabPopup'
import { filterTree, matchesName, visibleRows, type Node, type TreeRow } from './fileTreeModel'
import type { CSSProperties, DragEvent as ReactDragEvent, MouseEvent as ReactMouseEvent, KeyboardEvent as ReactKeyboardEvent } from 'react'
import { errorMessage, parentPath, useWorkbench, useWorkbenchStore } from '../store/workbenchStore'
import type { BundleExportItem, FileNode, FolderLocation, RootNode } from '../types/api'
import type { ModalState, TreeTarget } from '../types/ui'

type TreeFilter = 'all' | 'stars' | 'recent'
const filters = [{ id: 'all', name: '全部' }, { id: 'stars', name: '收藏' }, { id: 'recent', name: '最近' }] as const

function targetFor(node: Node): TreeTarget {
  if (node.type === 'root') return { rootId: node.rootId, folderPath: '', name: node.name, root: true }
  if (node.type === 'folder') return { rootId: node.rootId, folderPath: node.relPath, name: node.name }
  return { rootId: node.rootId, folderPath: parentPath(node.relPath), name: node.name, docId: node.docId }
}

export function fileIndex(tree: RootNode[]) {
  const result = new Map<string, FileNode>()
  function visit(node: Node) {
    if (node.type === 'file') result.set(node.docId, node)
    else node.children.forEach(visit)
  }
  tree.forEach(visit)
  return result
}

export function folderOptions(tree: RootNode[], rootId: string, exclude = '') {
  const result: { value: string; label: string }[] = []
  function collect(node: Node) {
    if (node.type === 'file') return
    const path = node.type === 'root' ? '' : node.relPath
    if (exclude && (path === exclude || path.startsWith(exclude + '/'))) return
    result.push({ value: path, label: path || node.name })
    node.children.forEach(collect)
  }
  const root = tree.find(item => item.id === rootId)
  if (root) collect(root)
  return result
}

function bundleSelection(node: Node): BundleExportItem {
  return node.type === 'root' ? { kind: 'root', rootId: node.rootId } :
    { kind: node.type, rootId: node.rootId, relPath: node.relPath }
}

interface Menu extends TabPopupAnchor { target: TreeTarget; selection: BundleExportItem; writable: boolean }
export function FileTree() {
  const tree = useWorkbench(state => state.tree)
  const active = useWorkbench(state => state.activeDocId)
  const stars = useWorkbench(state => state.stars)
  const recent = useWorkbench(state => state.recent)
  const focusFolder = useWorkbench(state => state.treeFocus)
  const actions = useWorkbenchStore().getState()
  const revealInFinder = useWorkbench(state => state.capabilities.revealInFinder)
  const [filter, setFilter] = useState<TreeFilter>('all')
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [menu, setMenu] = useState<Menu | null>(null)
  const list = useRef<HTMLUListElement>(null)
  const [searchExpanded, setSearchExpanded] = useState<Record<string, boolean>>({})
  const filterInput = useRef<HTMLInputElement>(null)
  const [drag, setDrag] = useState<TreeTarget | null>(null)
  const [drop, setDrop] = useState<string | null>(null)
  const index = useMemo(() => fileIndex(tree), [tree])
  const term = query.trim().toLocaleLowerCase()
  const selectedFile = active ? index.get(active) : undefined
  const folderRoot = focusFolder?.rootId ?? selectedFile?.rootId
  const folderPath = focusFolder?.folderPath ?? parentPath(selectedFile?.relPath ?? '')

  useEffect(() => {
    if (!folderRoot) return
    const open: Record<string, boolean> = {}
    let path = folderPath
    while (path) {
      open[`${folderRoot}:${path}`] = true
      path = parentPath(path)
    }
    open[`${folderRoot}:`] = true
    setExpanded(previous => ({ ...previous, ...open }))
  }, [active, folderRoot, folderPath, focusFolder])
  useEffect(() => {
    if (!focusFolder) return
    setFilter('all')
    setQuery('')
    const frame = requestAnimationFrame(() => {
      const selector = focusFolder.docId ? '[data-file-key]' : '[data-folder-key]'
      for (const row of document.querySelectorAll<HTMLElement>(selector)) {
        if (focusFolder.docId ? row.dataset.fileKey === focusFolder.docId :
          row.dataset.folderKey === `${focusFolder.rootId}:${focusFolder.folderPath}`) {
          row.scrollIntoView?.({ block: 'nearest' })
          row.querySelector('button')?.focus({ preventScroll: true })
          break
        }
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [focusFolder])
  const filtered = useMemo(() => term && filter === 'all' ? filterTree(tree, term) : { roots: tree, count: 0 },
    [term, tree, filter])
  const files = useMemo(() => filter === 'all' ? undefined : (filter === 'stars' ? stars : recent)
    .map(id => index.get(id)).filter((node): node is FileNode => !!node && matchesName(node, term)),
    [filter, stars, recent, index, term])
  const expansion = term ? searchExpanded : expanded
  const rows = useMemo(() => visibleRows(filtered.roots, expansion, !!term, files), [filtered, expansion, term, files])
  const matchCount = files?.length ?? filtered.count
  function toggle(row: TreeRow) {
    const update = term ? setSearchExpanded : setExpanded
    update(previous => ({ ...previous, [row.key]: !row.open }))
  }
  function activate(row: TreeRow) {
    if (row.node.type === 'file') void actions.openDoc(row.node.docId)
    else toggle(row)
  }
  function focus(index: number) {
    list.current?.children[index]?.querySelector<HTMLButtonElement>('.tree-main')?.focus()
  }
  function navigate(event: ReactKeyboardEvent<HTMLButtonElement>, row: TreeRow, index: number) {
    const { key, ctrlKey, metaKey, shiftKey } = event
    const folder = row.node.type !== 'file'
    const target = targetFor(row.node)
    if (key === 'ArrowDown') focus(index + 1)
    else if (key === 'ArrowUp') focus(index - 1)
    else if (key === 'ArrowRight') {
      if (folder && !row.open) toggle(row)
      else if (rows[index + 1]?.parent === index) focus(index + 1)
    } else if (key === 'ArrowLeft') {
      if (row.open) toggle(row)
      else if (row.parent >= 0) focus(row.parent)
    } else if (key === 'Enter') activate(row)
    else if (key === 'ContextMenu' || (shiftKey && key === 'F10')) {
      setMenu({ target, selection: bundleSelection(row.node), trigger: event.currentTarget, writable: row.writable })
    } else if (key === 'F2' || key === 'Delete' || (key === 'Backspace' && (ctrlKey || metaKey))) {
      if (row.writable && !target.root) actions.setModal({ type: key === 'F2' ? 'rename' : 'delete', target })
    } else return
    event.preventDefault()
    event.stopPropagation()
  }
  function closeMenu(restore = true) {
    setMenu(null)
    if (restore && menu?.trigger.isConnected) menu.trigger.focus()
  }
  function showMenu(event: ReactMouseEvent<HTMLElement>, row: TreeRow, context = false) {
    event.preventDefault()
    event.stopPropagation()
    const trigger = context ? event.currentTarget.querySelector<HTMLElement>('.tree-main')! : event.currentTarget
    setMenu({ target: targetFor(row.node), selection: bundleSelection(row.node), writable: row.writable, trigger,
      point: context ? { x: event.clientX, y: event.clientY } : undefined })
  }
  function canDrop(target: TreeTarget) {
    return !!drag && !target.docId && target.rootId === drag.rootId &&
      (drag.docId ? drag.folderPath !== target.folderPath : target.folderPath !== drag.folderPath &&
        !target.folderPath.startsWith(drag.folderPath + '/') && parentPath(drag.folderPath) !== target.folderPath) &&
      tree.some(root => root.id === target.rootId && root.exists && !root.readOnly)
  }
  function dropOn(event: ReactDragEvent, target: FolderLocation) {
    event.preventDefault()
    event.stopPropagation()
    if (drag) void actions.move(drag, target).catch(error => actions.notify(errorMessage(error)))
    setDrag(null)
    setDrop(null)
  }
  function renderRow(row: TreeRow, index: number) {
    const { node, key, depth, root, open: isOpen, writable } = row
    const target = targetFor(node)
    const isFile = node.type === 'file'
    const isRoot = node.type === 'root'
    const selected = isFile && active === node.docId
    const icon = isFile
      ? (node.kind === 'code' ? <FileCode2 /> : <FileText />)
      : isRoot ? <HardDrive /> : isOpen ? <FolderOpen /> : <Folder />
    return <li key={key}>
      <div
        className={`tree-row ${selected ? 'selected' : ''} ${drop === key ? 'drop-target' : ''} ${isRoot ? 'root-row' : ''}`}
        style={{ '--depth': depth } as CSSProperties}
        data-folder-key={isFile ? undefined : key}
        data-file-key={isFile ? key : undefined}
        onContextMenu={event => showMenu(event, row, true)}
        draggable={!isRoot && writable}
        onDragStart={event => {
          event.dataTransfer.setData('application/x-folio-node', key)
          event.dataTransfer.setData('text/plain', target.name)
          event.dataTransfer.effectAllowed = 'move'
          setDrag(target)
        }}
        onDragEnd={() => { setDrag(null); setDrop(null) }}
        onDragOver={event => {
          if (!writable || !canDrop(target)) return
          event.preventDefault()
          event.dataTransfer.dropEffect = 'move'
          setDrop(key)
        }}
        onDragLeave={() => setDrop(previous => previous === key ? null : previous)}
        onDrop={event => { if (writable && canDrop(target)) dropOn(event, target) }}
      >
        <button type="button" className="tree-main" aria-expanded={isFile ? undefined : isOpen}
          aria-current={selected ? 'page' : undefined} title={isFile ? node.relPath : isRoot ? node.path : node.relPath}
          onKeyDown={event => navigate(event, row, index)} onClick={() => activate(row)}>
          {isFile ? <span className="tree-chevron-spacer" /> : <ChevronRight className={isOpen ? 'tree-chevron expanded' : 'tree-chevron'} />}
          <span className="tree-icon">{icon}</span>
          <span className="truncate">{node.name}</span>
          {isRoot && !node.exists && <span className="tree-detail">离线</span>}
          {isRoot && node.readOnly && <Lock className="tree-detail" aria-label="只读" />}
          {isFile && stars.includes(node.docId) && <Star className="tree-detail tree-star" aria-label="已收藏" />}
        </button>
        <button type="button" className="icon-button tree-more" data-tooltip="更多操作" aria-label={`${node.name} 的操作`} onClick={event => showMenu(event, row)}><MoreHorizontal /></button>
      </div>
      {!files && root.truncated && rows[index + 1]?.root !== root && <p role="status" className="tree-truncated">
        {root.name} 文件过多，仅显示部分结果。请使用 ⌘K / Ctrl+K 搜索。
      </p>}
    </li>
  }

  const menuRoot = tree.find(root => root.id === menu?.target.rootId)
  const writable = menu?.writable && menuRoot?.exists && !menuRoot.readOnly
  const modal = (type: Extract<ModalState, { target: TreeTarget }>['type'], target: TreeTarget) => {
    closeMenu()
    actions.setModal({ type, target })
  }
  return <>
    <div className="sidebar-controls">
      <div className="segmented tree-filters" aria-label="文件视图">
        {filters.map(item => <button type="button" key={item.id} aria-pressed={filter === item.id} onClick={() => setFilter(item.id)}>{item.name}</button>)}
      </div>
      <div className="tree-filter-input">
        <Search aria-hidden="true" />
        <input ref={filterInput} aria-label="筛选文件树" placeholder="筛选文件…" value={query}
          onChange={event => { setSearchExpanded({}); setQuery(event.target.value) }} />
        {term && <span className="tree-match-count" role="status">{matchCount} 项</span>}
        {query && <button type="button" className="icon-button" aria-label="清除文件筛选" data-tooltip="清除筛选" onClick={() => {
          setQuery('')
          filterInput.current?.focus()
        }}><X /></button>}
      </div>
    </div>
    <div className="panel-scroll">
      <ul ref={list} className="tree-list" aria-label="文件列表">
        {rows.map(renderRow)}
      </ul>
      {!rows.length && <p className="panel-empty">{term ? '没有匹配的文件' : filter === 'stars' ? '暂无收藏' : filter === 'recent' ? '暂无最近文档' : '尚未挂载目录'}</p>}
    </div>
    {menu && menuRoot && <TabPopup anchor={menu} label={`${menu.target.name} 的操作`} close={closeMenu} className="tree-menu popup">
      {writable && !menu.target.docId && <>
        <button type="button" onClick={() => modal('create', menu.target)}>新建文档</button>
        <button type="button" onClick={() => modal('create-folder', menu.target)}>新建文件夹</button>
      </>}
      {menu.target.docId && <button type="button" onClick={() => {
        actions.toggleStar(menu.target.docId!); closeMenu()
      }}>{stars.includes(menu.target.docId) ? '取消收藏' : '收藏文档'}</button>}
      {writable && !menu.target.root && <>
        <button type="button" onClick={() => modal('rename', menu.target)}>重命名</button>
        <button type="button" onClick={() => modal('move', menu.target)}>移动到…</button>
      </>}
      {menu.target.root && <>
        <button type="button" onClick={() => modal('rename', menu.target)}>重命名挂载显示名</button>
        {!menuRoot.builtin && <button type="button" onClick={() => {
          closeMenu()
          void actions.updateRoot({ rootId: menuRoot.id, readOnly: !menuRoot.readOnly })
            .catch(error => actions.notify(errorMessage(error)))
        }}>{menuRoot.readOnly ? '切换为可写' : '切换为只读'}</button>}
      </>}
      {menuRoot.exists && <button type="button" onClick={() => {
        closeMenu()
        actions.setModal({ type: 'bundle-export', selection: menu.selection })
      }}>打包导出…</button>}
      {revealInFinder && menuRoot?.exists && <button type="button" onClick={() => {
        void actions.reveal(menu.target).catch(error => actions.notify(errorMessage(error))); closeMenu()
      }}>在 Finder 中显示</button>}
      {writable && !menu.target.root && <button type="button" className="danger-text" onClick={() => modal('delete', menu.target)}>
        {menu.target.docId ? '移入回收站' : '删除文件夹'}</button>}
      {menu.target.root && !menuRoot?.builtin && <button type="button" onClick={() => modal('unmount', menu.target)}>移除挂载</button>}
      {!menuRoot.exists && !menu.target.docId && !menu.target.root && <span className="menu-empty">目录离线</span>}
    </TabPopup>}
  </>
}
