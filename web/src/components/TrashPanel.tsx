import { FileText, Folder, RotateCcw, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { ApiError } from '../api/client'
import { errorMessage, useWorkbench } from '../store/workbenchStore'
import type { TrashItem } from '../types/api'

export function TrashPanel() {
  const items = useWorkbench(state => state.trash)
  const trashCount = useWorkbench(state => state.trashCount)
  const status = useWorkbench(state => state.trashStatus)
  const error = useWorkbench(state => state.trashError)
  const refresh = useWorkbench(state => state.refreshTrash)
  const restore = useWorkbench(state => state.restoreTrash)
  const setModal = useWorkbench(state => state.setModal)
  const notify = useWorkbench(state => state.notify)
  const [restoring, setRestoring] = useState<string | null>(null)
  async function restoreItem(item: TrashItem) {
    setRestoring(item.id)
    try { await restore({ id: item.id }) }
    catch (error) {
      if (error instanceof ApiError && (error.isConflict || error.status === 404 || error.status === 403 && !error.isInvalidToken)) {
        setModal({ type: 'restore', item })
        notify(error.message)
      } else notify(errorMessage(error))
    } finally { setRestoring(null) }
  }
  return <>
    <div className="trash-tools"><span>{trashCount} 个项目</span>
      <button className="text-button danger-text" type="button" disabled={status !== 'ready' || !trashCount || !!restoring}
        onClick={() => setModal({ type: 'empty-trash' })}>清空回收站</button>
    </div>
    <div className="panel-scroll list-pane">
      {(status === 'idle' || status === 'loading') && <p className="panel-empty" role="status">正在读取回收站…</p>}
      {status === 'error' && <div className="panel-empty">
        <p role="alert" className="form-error">无法读取回收站。{error}</p>
        <button type="button" className="button" onClick={() => void refresh()}>重试</button>
      </div>}
      {status === 'ready' && !items.length && <p className="panel-empty">回收站为空</p>}
      {status === 'ready' && <ul className="trash-list">
        {items.map(item => <li key={item.id} className="trash-row">
          {item.kind === 'folder' ? <Folder /> : <FileText />}
          <div className="trash-name">
            <span className="truncate" title={item.name}>{item.name}</span>
            <small className="truncate" title={item.originalRelPath ?? undefined}>{item.originalRelPath ?? new Date(item.deletedAtMs).toLocaleDateString()}</small>
          </div>
          <button type="button" className="icon-button" disabled={!!restoring} data-tooltip="恢复" aria-label={`恢复 ${item.name}`} onClick={() => void restoreItem(item)}><RotateCcw /></button>
          <button type="button" className="icon-button danger-text" data-tooltip="彻底删除" aria-label={`彻底删除 ${item.name}`} onClick={() => setModal({ type: 'trash-delete', item })}><Trash2 /></button>
        </li>)}
      </ul>}
    </div>
  </>
}
