import { useEffect, useState } from 'react'
import { ConfirmDialogs } from '../../components/ConfirmDialogs'
import { Dialog } from '../../components/Dialog'
import { errorMessage, useWorkbench, useWorkbenchStore } from '../../store/workbenchStore'
import { isExternalDocId, type Diff, type DocumentResult } from '../../types/api'
import { copyText } from '../../utils/clipboard'
import { DiffView } from './DiffView'
import { externalDiff } from './externalDiff'

export function ConflictModal({ docId, close }: { docId: string; close(): void }) {
  const store = useWorkbenchStore()
  const { api, notify, readDisk, save, useDiskVersion } = store.getState()
  const tab = useWorkbench(state => state.tabs.find(item => item.id === docId))
  const external = isExternalDocId(docId)
  const draftLabel = external ? '当前窗口的改动' : '草稿'
  const draft = tab?.text ?? ''
  const [disk, setDisk] = useState<DocumentResult>()
  const [comparison, setComparison] = useState<{ version: string; diff: Diff | null }>()
  const [showText, setShowText] = useState(false)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const [discarding, setDiscarding] = useState(false)
  const [confirm, setConfirm] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setComparison(undefined)
    setDisk(undefined)
    setError('')
    setConfirm(false)
    void (async () => {
      const result = await readDisk(docId, signal)
      if (signal.aborted) return
      setDisk(result)
      if (external) {
        setComparison({ version: result.doc.version, diff: externalDiff(result.doc.text, draft) })
        return
      }
      const diff = await api.diffText(docId, draft, signal)
      if (signal.aborted) return
      if (diff.version !== result.doc.version) throw new Error('磁盘版本已变化，请刷新比较')
      setComparison(diff)
    })().catch(reason => { if (!signal.aborted) setError(errorMessage(reason)) })
    return () => controller.abort()
  }, [docId, api, readDisk, draft, revision, external])
  const locked = !tab?.dirty || tab.saving || tab.document?.doc.readOnly || !disk || disk.doc.readOnly
  const current = () => store.getState().tabs.find(t => t.id === docId)
  async function overwrite() {
    if (!comparison || locked || current()?.text !== draft) return
    if (!draft.trim() && !confirm) return setConfirm(true)
    const epoch = store.getState().bootstrapEpoch
    await save(docId, confirm, comparison.version)
    if (store.getState().bootstrapEpoch !== epoch) return
    if (!current()?.dirty) close()
    else { setRevision(v => v + 1); notify(`覆盖未完成，已保留${draftLabel}并刷新比较`) }
  }
  return <><Dialog title="对照磁盘版本" close={close} wide>
    <div className="version-body conflict-body">
      <div className="toolbar">
        <button className="text-button" disabled={comparison?.diff === null} aria-pressed={!showText && comparison?.diff !== null} onClick={() => setShowText(false)}>磁盘 → {draftLabel} Diff</button>
        <button className="text-button" aria-pressed={showText || comparison?.diff === null} onClick={() => setShowText(true)}>全文对照</button>
        <button className="text-button" onClick={() => setRevision(v => v + 1)}>刷新比较</button>
      </div>
      {external && <p>未保存的改动仅保留在当前窗口。</p>}
      {error && <p role="alert">{error}</p>}
      {!comparison && !error && <p role="status">正在比较磁盘版本…</p>}
      {comparison?.diff === null && <p role="status">变更范围较大，已显示全文对照。</p>}
      {comparison?.diff && !showText ? <DiffView diff={comparison.diff} /> : disk &&
        <div className="version-columns">
          <label>磁盘版本<textarea readOnly value={disk.doc.text} /></label>
          <label>{external ? draftLabel : '你的草稿'}<textarea readOnly value={draft} /></label>
        </div>}
    </div>
    <footer className="dialog-actions">
      {confirm && <span role="alert">继续将清空磁盘正文。</span>}
      <button className="button" onClick={() => void copyText(draft, notify)}>{external ? '复制当前改动' : '复制草稿'}</button>
      <button className="button" disabled={!tab?.dirty || tab.saving} onClick={event => {
        event.currentTarget.focus()
        setDiscarding(true)
      }}>放弃修改并重载</button>
      <button className="button" disabled={locked} onClick={() => {
        if (disk) useDiskVersion(docId, disk)
        close()
      }}>使用此版本作为基准</button>
      <button className="button primary" disabled={locked || !comparison} onClick={() => void overwrite()}>
        {confirm ? '确认清空' : '以比较版本覆盖'}</button>
    </footer>
  </Dialog>
    {discarding && <ConfirmDialogs modal={{ type: 'discard', docId }} close={() => setDiscarding(false)}
      onConfirmed={() => { if (!current()?.dirty) close() }} />}
  </>
}
