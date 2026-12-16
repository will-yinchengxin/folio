import { ChevronRight, FileCode2, FileText, Folder, FolderOpen, HardDrive, Lock, MoreHorizontal, Search, Star } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { CSSProperties, DragEvent as ReactDragEvent, MouseEvent as ReactMouseEvent } from 'react'
import { errorMessage, parentPath, useWorkbench, useWorkbenchStore } from '../store/workbenchStore'
import type { FileNode, FolderLocation, RootNode, TreeNode } from '../types/api'
import type { ModalState, TreeTarget } from '../types/ui'

type TreeFilter = 'all' | 'stars' | 'recent'
type Node = TreeNode | RootNode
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

interface Menu { x: number; y: number; target: TreeTarget }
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
  const popup = useRef<HTMLDivElement>(null)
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
      for (const row of document.querySelectorAll<HTMLElement>('[data-folder-key]')) {
        if (row.dataset.folderKey === `${focusFolder.rootId}:${focusFolder.folderPath}`) {
          row.scrollIntoView?.({ block: 'nearest' })
          row.querySelector('button')?.focus({ preventScroll: true })
          break
        }
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [focusFolder])
  useEffect(() => {
    if (!menu) return
    function close(event: PointerEvent) {
      if (popup.current && !event.composedPath().includes(popup.current)) setMenu(null)
    }
    function escape(event: KeyboardEvent) { if (event.key === 'Escape') setMenu(null) }
    document.addEventListener('pointerdown', close, true)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', close, true)
      document.removeEventListener('keydown', escape)
    }
  }, [menu])
  function showMenu(event: ReactMouseEvent, target: TreeTarget, context = false) {
    event.preventDefault()
    event.stopPropagation()
    const button = event.currentTarget.getBoundingClientRect()
    setMenu({
      target,
      x: Math.max(6, Math.min(context ? event.clientX : button.left, window.innerWidth - 188)),
      y: Math.max(6, Math.min(context ? event.clientY : button.bottom + 3, window.innerHeight - 228)),
    })
  }
  function matches(node: Node): boolean {
    return !term || node.name.toLocaleLowerCase().includes(term) ||
      (node.type === 'file' && node.relPath.toLocaleLowerCase().includes(term)) ||
      (node.type !== 'file' && node.children.some(matches))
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
  function row(node: Node, depth: number, forceVisible = false) {
    if (!forceVisible && !matches(node)) return null
    const target = targetFor(node)
    const key = target.docId ?? `${target.rootId}:${target.folderPath}`
    const root = tree.find(item => item.id === target.rootId)
    const isFile = node.type === 'file'
    const isRoot = node.type === 'root'
    const isOpen = !isFile && (!!term || (expanded[key] ?? isRoot))
    const selected = isFile && active === node.docId
    const icon = isFile
      ? (node.kind === 'code' ? <FileCode2 /> : <FileText />)
      : isRoot ? <HardDrive /> : isOpen ? <FolderOpen /> : <Folder />
    return <li key={key}>
      <div
        className={`tree-row ${selected ? 'selected' : ''} ${drop === key ? 'drop-target' : ''} ${isRoot ? 'root-row' : ''}`}
        style={{ '--depth': depth } as CSSProperties}
        data-folder-key={isFile ? undefined : key}
        onContextMenu={event => showMenu(event, target, true)}
        draggable={!isRoot && !!root?.exists && !root.readOnly}
        onDragStart={event => {
          event.dataTransfer.setData('application/x-folio-node', key)
          event.dataTransfer.setData('text/plain', target.name)
          event.dataTransfer.effectAllowed = 'move'
          setDrag(target)
        }}
        onDragEnd={() => { setDrag(null); setDrop(null) }}
        onDragOver={event => {
          if (!canDrop(target)) return
          event.preventDefault()
          event.dataTransfer.dropEffect = 'move'
          setDrop(key)
        }}
        onDragLeave={() => setDrop(previous => previous === key ? null : previous)}
        onDrop={event => { if (canDrop(target)) dropOn(event, target) }}
      >
        <button type="button" className="tree-main" aria-expanded={isFile ? undefined : isOpen}
          aria-current={selected ? 'page' : undefined} title={isFile ? node.relPath : isRoot ? node.path : node.relPath}
          onClick={() => {
            if (isFile) void actions.openDoc(node.docId)
            else setExpanded(previous => ({ ...previous, [key]: !isOpen }))
          }}>
          {isFile ? <span className="tree-chevron-spacer" /> : <ChevronRight className={isOpen ? 'tree-chevron expanded' : 'tree-chevron'} />}
          <span className="tree-icon">{icon}</span>
          <span className="truncate">{node.name}</span>
          {isRoot && !node.exists && <span className="tree-detail">离线</span>}
          {isRoot && node.readOnly && <Lock className="tree-detail" aria-label="只读" />}
          {isFile && stars.includes(node.docId) && <Star className="tree-detail tree-star" aria-label="已收藏" />}
        </button>
        <button type="button" className="icon-button tree-more" aria-label={`${node.name} 的操作`} onClick={event => showMenu(event, target)}><MoreHorizontal /></button>
      </div>
      {!isFile && isOpen && <ul>{node.children.map(child => row(child, depth + 1, !!term && node.name.toLocaleLowerCase().includes(term)))}</ul>}
    </li>
  }

  const menuRoot = tree.find(root => root.id === menu?.target.rootId)
  const writable = menuRoot?.exists && !menuRoot.readOnly
  const modal = (type: Extract<ModalState, { target: TreeTarget }>['type'], target: TreeTarget) => {
    setMenu(null)
    actions.setModal({ type, target })
  }
  const visibleFiles = (filter === 'stars' ? stars : recent)
    .map(id => index.get(id)).filter(node => node !== undefined).filter(matches)
  const visibleRoots = tree.filter(matches)
  return <>
    <div className="sidebar-controls">
      <div className="segmented tree-filters" aria-label="文件视图">
        {filters.map(item => <button type="button" key={item.id} aria-pressed={filter === item.id} onClick={() => setFilter(item.id)}>{item.name}</button>)}
      </div>
      <label className="input-icon"><Search /><input aria-label="筛选文件树" placeholder="筛选文件…" value={query} onChange={event => setQuery(event.target.value)} /></label>
    </div>
    <div className="panel-scroll">
      <ul className="tree-list" aria-label="文件列表">
        {filter === 'all' ? visibleRoots.map(node => row(node, 0)) : visibleFiles.map(node => row(node, 0))}
      </ul>
      {(filter === 'all' ? !visibleRoots.length : !visibleFiles.length) && <p className="panel-empty">{term ? '没有匹配的文件' : filter === 'stars' ? '暂无收藏' : filter === 'recent' ? '暂无最近文档' : '尚未挂载目录'}</p>}
    </div>
    {menu && menuRoot && createPortal(<div ref={popup} className="tree-menu popup" aria-label={`${menu.target.name} 的操作`}
      onContextMenu={event => event.preventDefault()} style={{ left: menu.x, top: menu.y }}>
      {writable && !menu.target.docId && <>
        <button type="button" onClick={() => modal('create', menu.target)}>新建文档</button>
        <button type="button" onClick={() => modal('create-folder', menu.target)}>新建文件夹</button>
      </>}
      {menu.target.docId && <button type="button" onClick={() => {
        actions.toggleStar(menu.target.docId!); setMenu(null)
      }}>{stars.includes(menu.target.docId) ? '取消收藏' : '收藏文档'}</button>}
      {writable && !menu.target.root && <>
        <button type="button" onClick={() => modal('rename', menu.target)}>重命名</button>
        <button type="button" onClick={() => modal('move', menu.target)}>移动到…</button>
      </>}
      {menu.target.root && <>
        <button type="button" onClick={() => modal('rename', menu.target)}>重命名挂载显示名</button>
        {!menuRoot.builtin && <button type="button" onClick={() => {
          setMenu(null)
          void actions.updateRoot({ rootId: menuRoot.id, readOnly: !menuRoot.readOnly })
            .catch(error => actions.notify(errorMessage(error)))
        }}>{menuRoot.readOnly ? '切换为可写' : '切换为只读'}</button>}
      </>}
      {revealInFinder && menuRoot?.exists && <button type="button" onClick={() => {
        void actions.reveal(menu.target).catch(error => actions.notify(errorMessage(error))); setMenu(null)
      }}>在 Finder 中显示</button>}
      {writable && !menu.target.root && <button type="button" className="danger-text" onClick={() => modal('delete', menu.target)}>
        {menu.target.docId ? '移入回收站' : '删除文件夹'}</button>}
      {menu.target.root && !menuRoot?.builtin && <button type="button" onClick={() => modal('unmount', menu.target)}>移除挂载</button>}
      {!writable && !menu.target.docId && !menu.target.root && !(revealInFinder && menuRoot.exists) && <span className="menu-empty">{menuRoot.exists ? '只读挂载' : '目录离线'}</span>}
    </div>, document.body)}
  </>
}
