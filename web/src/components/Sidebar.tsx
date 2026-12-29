import { CalendarDays, FilePlus2, FolderPlus, PackageMinus, PackagePlus, PanelLeftClose, Search } from 'lucide-react'
import { useWorkbench } from '../store/workbenchStore'
import type { TreeTarget } from '../types/ui'
import { AssetsPanel } from './AssetsPanel'
import { FileTree } from './FileTree'
import { ResizeHandle } from './ResizeHandle'
import { TagExplorer } from './TagExplorer'
import { TasksPanel } from './TasksPanel'
import { TrashPanel } from './TrashPanel'

const titles = { files: '文件', tags: '标签', tasks: '待办', assets: '图片库', trash: '回收站' }
export function Sidebar({ newTarget, compact }: { newTarget: TreeTarget | null; compact: boolean }) {
  const rail = useWorkbench(state => state.rail)
  const width = useWorkbench(state => state.prefs.sidebarWidth)
  const zenMode = useWorkbench(state => state.zenMode)
  const compactPanel = useWorkbench(state => state.compactPanel)
  const togglePanel = useWorkbench(state => state.togglePanel)
  const closed = useWorkbench(state => state.prefs.sidebarClosed)
  const setPrefs = useWorkbench(state => state.setPrefs)
  const setModal = useWorkbench(state => state.setModal)
  const ready = useWorkbench(state => state.ready)
  const openDailyNote = useWorkbench(state => state.openDailyNote)
  if (closed && (!compact || compactPanel !== 'sidebar')) return <aside id="folio-sidebar" hidden />
  return <aside id="folio-sidebar" className="sidebar panel" hidden={compact && compactPanel !== 'sidebar'} inert={zenMode} aria-hidden={zenMode || undefined} aria-label={titles[rail]}>
    <div className="panel-heading">
      <h2>{titles[rail]}</h2>
      <div className={rail === 'files' ? 'toolbar files-toolbar' : 'toolbar'}>
        {rail === 'files' && <>
          <button className="icon-button" type="button" data-tooltip="新建文档" data-tooltip-pos="bottom" aria-label="新建文档" disabled={!newTarget}
            onClick={() => { if (newTarget) setModal({ type: 'create', target: newTarget }) }}><FilePlus2 /></button>
          <button className="icon-button" type="button" data-tooltip="今日笔记" data-tooltip-shortcut="⌘⇧D" data-tooltip-pos="bottom"
            aria-label="今日笔记" disabled={!ready} onClick={() => void openDailyNote()}><CalendarDays /></button>
          <button className="icon-button" type="button" data-tooltip="挂载目录" data-tooltip-pos="bottom" aria-label="挂载目录" onClick={() => setModal({ type: 'mount' })}><FolderPlus /></button>
          <button className="icon-button" type="button" data-tooltip="打包导出" data-tooltip-pos="bottom" aria-label="打包导出" disabled={!ready}
            onClick={() => setModal({ type: 'bundle-export' })}><PackageMinus /></button>
          <button className="icon-button" type="button" data-tooltip="导入分享包" data-tooltip-pos="bottom" aria-label="导入分享包" disabled={!ready}
            onClick={() => setModal({ type: 'bundle-import' })}><PackagePlus /></button>
        </>}
        <button className="icon-button" type="button" data-drawer-close data-tooltip="隐藏侧栏" data-tooltip-shortcut="⌘B" data-tooltip-pos="bottom" aria-label="隐藏侧栏" onClick={() => togglePanel('sidebar')}><PanelLeftClose /></button>
      </div>
    </div>
    {rail === 'files' && <button type="button" className="sidebar-search" data-tooltip="搜索文档" data-tooltip-shortcut="⌘K" onClick={() => setModal({ type: 'palette' })}><Search /><span>搜索文档</span><kbd>⌘K</kbd></button>}
    {rail === 'files' && <FileTree />}
    {rail === 'tags' && <TagExplorer />}
    {rail === 'tasks' && <TasksPanel />}
    {rail === 'assets' && <AssetsPanel />}
    {rail === 'trash' && <TrashPanel />}
    <ResizeHandle panel="sidebar" width={width} onCommit={sidebarWidth => setPrefs({ sidebarWidth })} />
  </aside>
}
