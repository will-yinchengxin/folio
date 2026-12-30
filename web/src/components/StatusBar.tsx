import { Focus } from 'lucide-react'
import { useWorkbench } from '../store/workbenchStore'
import { useMemo } from 'react'
import { SignatureWatermark } from './SignatureWatermark'
import { documentStats } from '../utils/document'
import { useDocumentPreview } from './DocumentPreview'
import { isExternalDocId } from '../types/api'

const connections = { online: '已连接', connecting: '连接中', reconnecting: '正在重连', offline: '离线' } as const

export function StatusBar({ drawerOpen = false }: { drawerOpen?: boolean }) {
  const tab = useWorkbench(state => state.tabs.find(item => item.id === state.activeDocId))
  const { stats: deferred, preview } = useDocumentPreview()
  const text = tab?.text ?? ''
  // Avoid a Unicode word scan on every keystroke in large documents.
  const stats = useMemo(() => text === preview.text || text.length > 50_000 ? deferred : documentStats(text),
    [text, preview.text, deferred])
  const connection = useWorkbench(state => state.connection)
  const types = useWorkbench(state => state.docTypes)
  const view = useWorkbench(state => state.view)
  const zenMode = useWorkbench(state => state.zenMode)
  const toggleZenMode = useWorkbench(state => state.toggleZenMode)
  const autoSave = useWorkbench(state => state.uiPrefs.autoSave)
  const setUiPrefs = useWorkbench(state => state.setUiPrefs)
  const cursor = useWorkbench(state => tab && state.cursorByDocId[tab.id]) ?? tab?.cursor
  const doc = tab?.document?.doc
  const external = isExternalDocId(tab?.id)
  const sync = tab?.orphaned ? '原文件已移走或删除' : tab?.saving ? '正在保存' : tab?.externalChanged ? '外部变更' : tab?.dirty ? '草稿未保存' :
    connection === 'online' ? '已同步' : null
  return <footer className="status-bar" aria-label="工作台状态" inert={zenMode || drawerOpen} aria-hidden={zenMode || drawerOpen || undefined}>
    <div className="status-group status-start">
      <span className="status-indicator" data-online={connection === 'online'}><i />{connections[connection]}</span>
      {sync && <span className="sync-status">{sync}</span>}
    </div>
    {doc && tab && <div className="status-group status-details">
      <span className="document-stats">{stats.words} 字词</span>
      <span title="预计阅读时长">约 {stats.minutes} 分钟</span>
      {view !== 'read' && cursor && <span className="cursor-status">行 {cursor.line}, 列 {cursor.column}</span>}
      <span className="document-kind">{types.find(type => type.kind === doc.kind)?.label ?? doc.kind}</span>
    </div>}
    <SignatureWatermark />
    <button type="button" className="status-autosave" aria-pressed={autoSave}
      data-tooltip={autoSave ? '停止编辑 2 秒后自动保存，点击关闭' : external
        ? '手动 ⌘S 保存（未保存改动仅保留在当前窗口）' : '手动 ⌘S 保存（本地草稿会自动保留），点击开启自动保存'}
      data-tooltip-pos="top" onClick={() => setUiPrefs({ autoSave: !autoSave })}>自动保存：{autoSave ? '开' : '关'}</button>
    <button type="button" className="icon-button status-button" aria-label="专注模式" aria-pressed={zenMode}
      data-tooltip="切换专注模式" data-tooltip-shortcut="⌘⇧F" onClick={() => {
        toggleZenMode()
        document.getElementById('folio-zen-toggle')?.focus()
      }}><Focus /></button>
  </footer>
}
