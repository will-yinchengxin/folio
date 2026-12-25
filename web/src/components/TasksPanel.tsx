import { FileText } from 'lucide-react'
import { useMemo } from 'react'
import { joinPath, parentPath, useWorkbench } from '../store/workbenchStore'
import type { IndexedTask } from '../types/api'

const statuses = [['open', '未完成'], ['all', '全部'], ['done', '已完成']] as const
const readOnlyTooltip = '只读目录中的待办无法直接修改'

export function TasksPanel() {
  const roots = useWorkbench(state => state.roots)
  const tasks = useWorkbench(state => state.tasks)
  const filters = useWorkbench(state => state.taskFilters)
  const loading = useWorkbench(state => state.tasksLoading)
  const error = useWorkbench(state => state.tasksError)
  const setFilters = useWorkbench(state => state.setTaskFilters)
  const openDoc = useWorkbench(state => state.openDoc)
  const toggleTaskItem = useWorkbench(state => state.toggleTaskItem)
  const groups = useMemo(() => {
    const groups = new Map<string, IndexedTask[]>()
    for (const item of tasks?.items ?? []) {
      const group = groups.get(item.docId)
      if (group) group.push(item)
      else groups.set(item.docId, [item])
    }
    return [...groups.values()]
  }, [tasks])
  const counts = { open: tasks?.openCount, done: tasks?.doneCount, all: tasks && tasks.openCount + tasks.doneCount }
  return <>
    <div className="sidebar-controls">
      <div className="segmented task-status" role="group" aria-label="待办状态">
        {statuses.map(([status, label]) => <button type="button" key={status} aria-pressed={filters.status === status}
          onClick={() => setFilters({ status })}>{label} <span>{counts[status] ?? '–'}</span></button>)}
      </div>
      {roots.length > 1 && <select aria-label="待办目录" value={filters.rootId ?? ''}
        onChange={event => setFilters({ rootId: event.target.value || undefined })}>
        <option value="">所有目录</option>
        {roots.map(root => <option key={root.id} value={root.id}>{root.name}</option>)}
      </select>}
      <input type="search" aria-label="搜索待办" placeholder="搜索待办…" value={filters.query ?? ''}
        onChange={event => setFilters({ query: event.target.value })} />
    </div>
    <div className="panel-scroll list-pane tasks-list" aria-busy={loading}>
      {error && <p className="panel-empty" role="alert">{error}</p>}
      {!tasks && loading && <p className="panel-empty">正在加载待办…</p>}
      {tasks?.truncated && <p className="panel-empty">共 {tasks.total} 条待办，显示前 {tasks.items.length} 条</p>}
      {tasks && !tasks.items.length && <p className="panel-empty">暂无符合条件的待办</p>}
      {groups.map(items => {
        const first = items[0]
        const path = joinPath(first.rootName, parentPath(first.relPath))
        return <section className="task-group" key={first.docId} aria-label={first.name}>
          <h3 className="list-heading"><FileText /><strong className="truncate">{first.name}</strong>
            <span className="row-count" aria-label={`${items.length} 条待办`}>{items.length}</span>
          </h3>
          <p className="task-path truncate" title={joinPath(first.rootName, first.relPath)}>{path}</p>
          <ul>
            {items.map(item => {
              const label = item.text || '空白待办'
              return <li className="task-row" key={item.lineNumber}>
                <span className="task-checkbox" data-tooltip={item.readOnly ? readOnlyTooltip : undefined}>
                  <input type="checkbox" checked={item.checked} disabled={item.readOnly}
                    aria-label={`${item.checked ? '重新打开' : '完成'}待办：${label}`}
                    aria-description={item.readOnly ? readOnlyTooltip : undefined}
                    onChange={() => void toggleTaskItem(item)} />
                </span>
                <button type="button" className="list-row task-link" aria-label={label} aria-description={item.sectionTitle || undefined}
                  onClick={() => void openDoc(item.docId, item.lineNumber)}>
                  <span>{label}</span>
                  {item.sectionTitle && <small className="truncate" title={item.sectionTitle}>{item.sectionTitle}</small>}
                </button>
              </li>
            })}
          </ul>
        </section>
      })}
    </div>
  </>
}
