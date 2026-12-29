import { ArrowLeft, FileText, Hash } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { useWorkbench } from '../store/workbenchStore'
import { fileIndex } from './FileTree'

export function TagExplorer() {
  const tags = useWorkbench(state => state.tags)
  const tree = useWorkbench(state => state.tree)
  const active = useWorkbench(state => state.activeDocId)
  const openDoc = useWorkbench(state => state.openDoc)
  const [tag, setTag] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  const filterInput = useRef<HTMLInputElement>(null)
  const visibleTags = tags.filter(entry => entry.tag.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()))
  const group = tags.find(entry => entry.tag === tag)
  const index = useMemo(() => fileIndex(tree), [tree])
  return <>
    <div className="sidebar-controls">
      {tag
        ? <button type="button" className="text-button tag-back" onClick={() => setTag(null)}><ArrowLeft /> 所有标签</button>
        : <input ref={filterInput} value={filter} placeholder="筛选标签…" aria-label="筛选标签" onChange={event => setFilter(event.target.value)} />}
    </div>
    <div className="panel-scroll list-pane">
      {tag && <>
        <h3 className="list-heading"><Hash /> {tag} <span>{group?.count ?? 0}</span></h3>
        {group?.docIds.map(id => {
          const file = index.get(id)
          return file && <button key={id} type="button" className="list-row" aria-current={active === id ? 'page' : undefined} onClick={() => void openDoc(id)}>
            <FileText /><span className="truncate">{file.name}</span>
          </button>
        })}
        {!group && <p className="panel-empty">这个标签暂无文档</p>}
      </>}
      {!tag && visibleTags.map(entry =>
        <button type="button" className="list-row" key={entry.tag} onClick={() => setTag(entry.tag)}>
          <Hash /><span className="truncate">{entry.tag}</span><span className="row-count">{entry.count}</span>
        </button>
      )}
      {!tag && !tags.length && <p className="panel-empty">当前工作区尚无标签。在文档中使用 #标签，按主题整理笔记。</p>}
      {!tag && tags.length > 0 && !visibleTags.length && <div className="panel-empty">
        <span role="status">没有匹配的标签</span>{' '}
        <button type="button" className="text-button" onClick={() => {
          setFilter('')
          filterInput.current?.focus()
        }}>清除筛选</button>
      </div>}
    </div>
  </>
}
