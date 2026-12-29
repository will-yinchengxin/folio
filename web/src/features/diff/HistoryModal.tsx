import { useEffect, useState } from 'react'
import { ApiError } from '../../api/client'
import { Dialog } from '../../components/Dialog'
import { errorMessage, type RestoreTarget, useWorkbench, useWorkbenchStore } from '../../store/workbenchStore'
import type { PostRoutes, Snapshot } from '../../types/api'
import { copyText } from '../../utils/clipboard'
import { DiffView } from './DiffView'

type Preview = PostRoutes['doc/preview'][1]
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
  const [confirm, setConfirm] = useState<RestoreTarget>()
  const draftRevision = useWorkbench(s => s.draftRevision)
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
    setConfirm(undefined)
    setPreview(undefined)
    void api.previewSnapshot(docId, selected, signal).then(result => {
      if (signal.aborted) return
      if (result.snapshotId !== selected) throw new Error('快照已变化，请刷新重试')
      setPreview(result)
    }).catch(e => { if (!signal.aborted) setError(errorMessage(e)) })
    return () => controller.abort()
  }, [api, docId, selected, revision])
  const current = preview?.snapshotId === selected ? preview : undefined
  useEffect(() => {
    if (!confirm || tab?.saving) return
    try { store.getState().checkRestore(docId, selected, confirm) }
    catch (e) { setConfirm(undefined); setError(errorMessage(e)) }
  }, [confirm, docId, selected, tab, draftRevision, store])

  async function apply() {
    if (!current || current.readonly || !tab?.document || tab.document.doc.readOnly) return
    if ((!current.text.trim() || tab.dirty) && !confirm) {
      setError('')
      return setConfirm(store.getState().captureRestore(tab, selected))
    }
    const epoch = store.getState().bootstrapEpoch
    try {
      const target = confirm ?? store.getState().captureRestore(tab, selected)
      store.getState().checkRestore(docId, selected, target)
      setConfirm(undefined)
      await restore(docId, selected, current.currentVersion, !current.text.trim(), target)
      if (store.getState().bootstrapEpoch !== epoch || store.getState().tabs.find(t => t.id === docId)?.orphaned) return
      notify('已恢复快照')
      close()
    } catch (e) {
      setConfirm(undefined)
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
          onClick={() => { setSelected(s.snapshotId); setError(''); setConfirm(undefined) }}>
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
      <button key={confirm ? 'confirm' : 'restore'} className="button primary" disabled={!current || !tab?.document || tab.saving || tab.document.doc.readOnly || current.readonly}
        onClick={() => void apply()}>{confirm ? '确认恢复' : '恢复快照'}</button>
    </footer>
  </Dialog>
}
