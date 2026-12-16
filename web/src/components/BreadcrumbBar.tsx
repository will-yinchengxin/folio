import { AlertCircle, Lock } from 'lucide-react'
import { useWorkbench } from '../store/workbenchStore'
import type { Tab } from '../types/ui'

export function BreadcrumbBar({ tab }: { tab: Tab | undefined }) {
  const reload = useWorkbench(state => state.reload)
  const setModal = useWorkbench(state => state.setModal)
  const doc = tab?.document?.doc
  if (!doc || !tab) return null
  return <>
    {doc.readOnly && <div className="external-banner"><Lock /><span>只读挂载</span></div>}
    {tab.externalChanged && <div className="external-banner" role="status">
      <AlertCircle /><span>{tab.dirty ? '磁盘版本已变更，草稿仍保留。' : '磁盘版本已变更。'}</span>
      <button type="button" className="text-button" onClick={() => {
        if (tab.dirty) setModal({ type: 'disk-version', docId: tab.id })
        else void reload(tab.id)
      }}>{tab.dirty ? '对比差异' : '读取磁盘版本'}</button>
      {tab.dirty && <button type="button" className="text-button" onClick={() => setModal({ type: 'discard', docId: tab.id })}>放弃草稿</button>}
    </div>}
  </>
}
