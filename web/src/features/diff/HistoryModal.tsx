import { useEffect, useState } from 'react'
import { ApiError } from '../../api/client'
import { Dialog } from '../../components/Dialog'
import { errorMessage, useWorkbench, useWorkbenchStore } from '../../store/workbenchStore'
import type { PostRoutes, Snapshot } from '../../types/api'
import { copyText } from '../../utils/clipboard'
import { DiffView } from './DiffView'

type Preview = PostRoutes['doc/preview'][1] & { diskVersion: string; readOnly: boolean }
export function HistoryModal({ docId, close }: { docId: string; close(): void }) {
  const store = useWorkbenchStore()
  const api = useWorkbench(s => s.api)
  const notify = useWorkbench(s => s.notify)
  const tab = useWorkbench(s => s.tabs.find(t => t.id === docId))
  const restore = useWorkbench(s => s.restoreSnapshot)
  const [items, setItems] = useState<Snapshot[]>()
  const [selected, setSelected] = useState('')
  const [preview, setPreview] = useState<Preview>()
  const [diff, setDiff] = useState(false)
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void api.post('doc/history', { docId }, signal).then(({ snapshots }) => {
      if (signal.aborted) return
      setItems(snapshots)
      setSelected(id => snapshots.some(s => s.snapshotId === id) ? id : snapshots[0]?.snapshotId ?? '')
    }).catch(e => { if (!signal.aborted) setError(errorMessage(e)) })
    return () => controller.abort()
  }, [api, docId, revision])
  useEffect(() => {
    if (!selected) return
    const controller = new AbortController()
    const { signal } = controller
    setConfirm(false)
    setPreview(undefined)
    void (async () => {
      // Preview.version hashes the snapshot. Bracket its diff with disk version checks.
      const before = await api.post('doc/check', { docId }, signal)
      if (signal.aborted) return
      const result = await api.post('doc/preview', { docId, snapshotId: selected }, signal)
      if (signal.aborted) return
      const { doc } = await api.read(docId, signal)
      if (signal.aborted) return
      if (before.version !== doc.version) throw new Error('预览期间文件已变化，请刷新后再恢复')
      if (result.snapshotId !== selected) throw new Error('快照已变化，请刷新重试')
      setPreview({ ...result, diskVersion: doc.version, readOnly: doc.readOnly })
    })().catch(e => { if (!signal.aborted) setError(errorMessage(e)) })
    return () => controller.abort()
  }, [api, docId, selected, revision])
  const current = preview?.snapshotId === selected ? preview : undefined
  async function apply() {
    if (!current || current.readOnly || tab?.document?.doc.readOnly) return
    if ((!current.text.trim() || tab?.dirty) && !confirm) return setConfirm(true)
    const epoch = store.getState().bootstrapEpoch
    try {
      await restore(docId, selected, current.diskVersion, !current.text.trim())
      if (store.getState().bootstrapEpoch !== epoch || store.getState().tabs.find(t => t.id === docId)?.orphaned) return
      notify('已恢复快照')
      close()
    } catch (e) {
      if (e instanceof ApiError && e.isConflict) {
        setPreview(undefined)
        setRevision(v => v + 1)
        setError('磁盘版本已变化，正在重新比较。请核对后再恢复。')
        setDiff(true)
      } else setError(errorMessage(e))
    }
  }
  return <Dialog title="历史快照" close={close} wide>
    <div className="history-grid">
      <nav aria-label="快照时间线">
        {!items && !error && <p>正在读取快照…</p>}
        {items?.length === 0 && <p>暂无历史快照</p>}
        {items?.map(s => <button key={s.snapshotId} title={s.name} aria-pressed={selected === s.snapshotId}
          onClick={() => { setSelected(s.snapshotId); setError(''); setConfirm(false) }}>
          {s.original ? '初始版本' : new Date(s.mtimeMs).toLocaleString('zh-CN')}<small>{s.size.toLocaleString()} B</small>
        </button>)}
      </nav>
      <div className="version-body">
        <div className="toolbar">
          <button className="text-button" aria-pressed={!diff} onClick={() => setDiff(false)}>全文预览</button>
          <button className="text-button" aria-pressed={diff} onClick={() => setDiff(true)}>磁盘 → 快照 Diff</button>
        </div>
        {error && <div role="alert">{error}<button className="text-button" onClick={() => { setError(''); setRevision(v => v + 1) }}>刷新</button></div>}
        {selected && !current && !error && <p role="status">正在加载快照对比…</p>}
        {current && (diff ? <DiffView diff={current.diff} /> : <pre className="snapshot-text">{current.text || '空文档'}</pre>)}
      </div>
    </div>
    <footer className="dialog-actions">
      {confirm && <span role="alert">{current?.text.trim() ? '恢复会丢弃当前草稿。' : '此快照会清空文档及草稿。'}</span>}
      <button className="button" disabled={!current} onClick={() => current && void copyText(current.text, notify)}>复制快照</button>
      <button className="button primary" disabled={!current || !tab?.document || tab.saving || tab.document.doc.readOnly || current.readOnly}
        onClick={() => void apply()}>{confirm ? '确认恢复' : '恢复快照'}</button>
    </footer>
  </Dialog>
}
