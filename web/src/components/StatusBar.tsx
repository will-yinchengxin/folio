import { useWorkbench } from '../store/workbenchStore'
import type { Tab } from '../types/ui'
export function StatusBar({ tab, stats }: { tab: Tab | undefined; stats: { words: number; minutes: number } }) {
  const connection = useWorkbench(state => state.connection)
  const types = useWorkbench(state => state.docTypes)
  const doc = tab?.document?.doc
  const label = tab?.saving ? '正在保存' : tab?.externalChanged ? '外部变更' : tab?.dirty ? '草稿未保存' : connection !== 'online' ? ({ connecting: '连接中', reconnecting: '正在重连', offline: '离线' } as const)[connection] : '已同步'
  return <footer className="status-bar" aria-label="工作台状态"><span className="status-indicator"><i />{label}</span>{doc && <div className="status-group"><span>{stats.words} 字词</span><span>{types.find(type => type.kind === doc.kind)?.label ?? doc.kind}</span></div>}</footer>
}
