import { AlertCircle, ChevronRight, Lock } from 'lucide-react'
import { documentName, joinPath, useWorkbench } from '../store/workbenchStore'
import type { Tab } from '../types/ui'
import { copyText } from '../utils/clipboard'

export function BreadcrumbBar({ tab }: { tab: Tab | undefined }) {
  const discardOrphan = useWorkbench(state => state.discardOrphan)
  const reload = useWorkbench(state => state.reload)
  const setModal = useWorkbench(state => state.setModal)
  const focusFolder = useWorkbench(state => state.focusFolder)
  const notify = useWorkbench(state => state.notify)
  const zenMode = useWorkbench(state => state.zenMode)
  const root = useWorkbench(state => state.roots.find(item => item.id === tab?.document?.doc.rootId))
  const doc = tab?.document?.doc
  if (!doc || !tab) return null
  let path = ''
  const segments = [{ name: root?.name ?? doc.rootName, path }, ...doc.relPath.split('/').slice(0, -1)
    .map(name => ({ name, path: path = joinPath(path, name) }))]
  const name = documentName(tab)
  return <>
    {(!zenMode || doc.readOnly) && <div className="document-location">
      {!zenMode && <nav className="document-path" aria-label="文档路径">
        <ol>
          {segments.map(segment => <li key={segment.path}>
            <button type="button" data-drawer-trigger="sidebar" className="truncate"
              aria-label={`定位目录：${segment.name}`} title={segment.path || segment.name}
              onClick={() => focusFolder({ rootId: doc.rootId, folderPath: segment.path })}>{segment.name}</button>
            <ChevronRight aria-hidden="true" />
          </li>)}
          <li><button type="button" className="truncate" aria-current="page" aria-label={`复制文档路径：${name}`}
            title={doc.relPath} onClick={() => void copyText(doc.relPath, notify)}>{name}</button></li>
        </ol>
      </nav>}
      {doc.readOnly && <span className="readonly-label"><Lock /><span>只读挂载</span></span>}
    </div>}
    {tab.orphaned ? <div className="external-banner" role="alert">
      <AlertCircle /><span>原文件已被移动或删除，未保存正文已保留</span>
      <button type="button" className="text-button" onClick={() => void copyText(tab.text, notify)}>复制正文</button>
      <button type="button" className="text-button" disabled={!!tab.inline || tab.saving}
        onClick={() => setModal({ type: 'save-as', docId: tab.id })}>另存为</button>
      <button type="button" className="text-button danger-text" disabled={!!tab.inline || tab.saving}
        onClick={() => discardOrphan(tab.id)}>关闭并丢弃草稿</button>
    </div> : tab.externalChanged && <div className="external-banner" role="status">
      <AlertCircle /><span>{tab.dirty ? '磁盘版本已变更，草稿仍保留。' : '磁盘版本已变更。'}</span>
      <button type="button" className="text-button" onClick={() => {
        if (tab.dirty) setModal({ type: 'disk-version', docId: tab.id })
        else void reload(tab.id)
      }}>{tab.dirty ? '对比差异' : '读取磁盘版本'}</button>
      {tab.dirty && <button type="button" className="text-button" onClick={() => setModal({ type: 'discard', docId: tab.id })}>放弃草稿</button>}
    </div>}
  </>
}

export function DraftBanners() {
  const warning = useWorkbench(state => state.draftWarning)
  const id = useWorkbench(state => state.activeDocId)
  const conflict = useWorkbench(state => !!id && state.draftConflicts.includes(id))
  const retry = useWorkbench(state => state.retryDrafts)
  const keep = useWorkbench(state => state.keepDraft)
  const setModal = useWorkbench(state => state.setModal)
  const manage = () => setModal({ type: 'prefs' })
  return <>
    {warning && <div className="external-banner draft-banner" role="alert">
      <AlertCircle /><span>{warning}</span>
      <button className="text-button" onClick={manage}>查看本地草稿</button>
      <button className="text-button" onClick={retry}>重试保存草稿</button>
    </div>}
    {id && conflict && <div className="external-banner draft-banner" role="status">
      <AlertCircle /><span>此文档有多个窗口的草稿，所有版本均已保留。</span>
      <button className="text-button" onClick={() => keep(id)}>保留当前版本</button>
      <button className="text-button" onClick={manage}>管理竞争草稿</button>
    </div>}
  </>
}
