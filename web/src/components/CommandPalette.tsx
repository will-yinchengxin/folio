import { ArrowDown, ArrowUp, CornerDownLeft, FileText, Search, Terminal } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { errorMessage, useWorkbench, useWorkbenchStore } from '../store/workbenchStore'
import type { SearchQuery, SearchResult } from '../types/api'
import type { TreeTarget } from '../types/ui'
import { downloadHtml, printPdf } from '../utils/export'
import { Dialog } from './Dialog'

export function parseSearch(input: string, filters: Omit<SearchQuery, 'query'> = {}): SearchQuery {
  const next = { ...filters }
  const query = input.replace(/(?:^|\s)(root|kind|tag|ext):(?:"([^"]+)"|([^\s"]+))/g, (_match, key: string, quoted: string | undefined, bare: string | undefined) => {
    next[key === 'root' ? 'rootId' : key as 'kind' | 'tag' | 'ext'] = quoted ?? bare
    return ' '
  }).trim().replace(/\s+/g, ' ')
  return { ...next, query }
}

export function CommandPalette({ close, newTarget }: { close: () => void; newTarget: TreeTarget | null }) {
  const store = useWorkbenchStore()
  const roots = useWorkbench(state => state.roots)
  const tags = useWorkbench(state => state.tags)
  const types = useWorkbench(state => state.docTypes)
  const search = useWorkbench(state => state.search)
  const tab = useWorkbench(state => state.tabs.find(item => item.id === state.activeDocId))
  const [input, setInput] = useState('')
  const [rootId, setRoot] = useState('')
  const [kind, setKind] = useState('')
  const [tag, setTag] = useState('')
  const [selected, setSelected] = useState(0)
  const [result, setResult] = useState<SearchResult | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const list = useId()
  const commands = input.trimStart().startsWith('>')
  const parsed = parseSearch(input, { rootId: rootId || undefined, kind: kind || undefined, tag: tag || undefined })
  const rootFilter = roots.find(root => root.name === parsed.rootId)?.id ?? parsed.rootId
  const { query, kind: kindFilter, tag: tagFilter, ext } = parsed

  useEffect(() => {
    if (commands) return
    const controller = new AbortController()
    setSelected(0)
    setResult(null)
    setError('')
    setPending(true)
    const timer = setTimeout(async () => {
      try {
        const data = await search({ query, rootId: rootFilter, kind: kindFilter, tag: tagFilter, ext }, controller.signal)
        if (!controller.signal.aborted) setResult(data)
      } catch (reason) {
        if (!controller.signal.aborted) setError(errorMessage(reason))
      } finally { if (!controller.signal.aborted) setPending(false) }
    }, 140)
    return () => { clearTimeout(timer); controller.abort() }
  }, [commands, query, rootFilter, kindFilter, tagFilter, ext, search])

  const activeDoc = tab?.document?.doc
  const state = store.getState()
  const actions = [
    { label: '新建文档', alias: 'new create', enabled: !!newTarget, run: () => { if (newTarget) state.setModal({ type: 'create', target: newTarget }) } },
    { label: '挂载目录', alias: 'mount folder', enabled: true, run: () => state.setModal({ type: 'mount' }) },
    { label: '保存文档', alias: 'save', key: '⌘S', enabled: !!tab?.dirty && !activeDoc?.readOnly, run: () => { if (tab) void state.save(tab.id) } },
    { label: '导出 HTML', alias: 'export html', enabled: !!activeDoc, run: () => {
      if (tab && activeDoc) void downloadHtml(activeDoc.name ?? 'Folio', tab.text, activeDoc.kind, path => state.readImage(tab.id, path))
        .catch(error => state.notify(errorMessage(error)))
    } },
    { label: '打印或保存 PDF', alias: 'print pdf', enabled: !!activeDoc, run: printPdf },
    { label: '切换文件侧栏', alias: 'toggle sidebar', key: '⌘B', enabled: true, run: () => state.togglePanel('sidebar') },
    { label: '切换检查器', alias: 'toggle inspector', key: '⌘\\', enabled: true, run: () => state.togglePanel('inspector') },
    { label: '打开图片库', alias: 'assets images gallery', enabled: true, run: () => state.setRail('assets') },
    { label: '清理未引用图片', alias: 'cleanup unused images assets', enabled: true, run: () => { void state.cleanupAssets('trash_unreferenced').catch(error => state.notify(errorMessage(error))) } },
    { label: '打开回收站', alias: 'trash', enabled: true, run: () => state.setRail('trash') },
    ...([['native', '现代原生'], ['paper', '暖白纸张'], ['pro', '专业效率'], ['graphite', '石墨深色']] as const).map(([theme, name]) => ({ label: `切换主题：${name}`, alias: `theme ${theme}`, enabled: true, run: () => state.setPrefs({ theme }) })),
    { label: '偏好设置', alias: 'preferences settings', enabled: true, run: () => state.setModal({ type: 'prefs' }) },
    { label: '切换阅读视图', alias: 'read', key: '⌘1', enabled: !!tab, run: () => state.setView('read') },
    { label: '切换编辑视图', alias: 'edit', key: '⌘2', enabled: !!tab, run: () => state.setView('edit') },
    { label: '切换分栏视图', alias: 'split', key: '⌘3', enabled: !!tab, run: () => state.setView('split') },
  ]
  const commandTerm = input.trimStart().slice(1).trim().toLocaleLowerCase()
  const visibleActions = actions.filter(action => action.enabled && `${action.label} ${action.alias}`.toLocaleLowerCase().includes(commandTerm))
  const count = commands ? visibleActions.length : result?.results.length ?? 0
  const index = Math.min(selected, Math.max(count - 1, 0))
  useEffect(() => {
    document.getElementById(`${list}-${index}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [list, index])

  function choose(position: number) {
    if (commands) {
      const action = visibleActions[position]
      if (!action) return
      close()
      action.run()
    } else {
      const hit = result?.results[position]
      if (!hit) return
      close()
      void state.openDoc(hit.docId, hit.matches[0]?.lineNumber)
    }
  }

  return <Dialog title="搜索与命令" close={close} palette>
    <div className="palette-input">
      {commands ? <Terminal /> : <Search />}
      <input role="combobox" aria-label="搜索文档或命令" autoComplete="off" data-initial-focus
        placeholder="搜索文档，或输入 > 执行命令…" value={input}
        aria-controls={list} aria-expanded="true" aria-autocomplete="list"
        aria-activedescendant={count ? `${list}-${index}` : undefined}
        onChange={event => { setInput(event.target.value); setSelected(0) }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            if (count) setSelected((index + (event.key === 'ArrowDown' ? 1 : -1) + count) % count)
          } else if (event.key === 'Enter' && count) { event.preventDefault(); choose(index) }
        }} />
      <button type="button" className="escape-key" onClick={close} aria-label="关闭搜索"><kbd>Esc</kbd></button>
    </div>
    {!commands && <div className="search-filters" aria-label="搜索筛选">
      <label className={rootFilter ? 'applied' : ''}>目录<select aria-label="搜索目录" value={rootId} onChange={event => setRoot(event.target.value)}>
        <option value="">全部</option>{roots.map(root => <option value={root.id} key={root.id}>{root.name}</option>)}
      </select></label>
      <label className={kindFilter ? 'applied' : ''}>类型<select aria-label="搜索类型" value={kind} onChange={event => setKind(event.target.value)}>
        <option value="">全部</option>{types.map(type => <option value={type.kind} key={type.kind}>{type.label}</option>)}
      </select></label>
      <label className={tagFilter ? 'applied' : ''}>标签<select aria-label="搜索标签" value={tag} onChange={event => setTag(event.target.value)}>
        <option value="">全部</option>{tags.map(item => <option value={item.tag} key={item.tag}>#{item.tag}</option>)}
      </select></label>
    </div>}
    <div className="palette-results" id={list} role="listbox" aria-label={commands ? '命令' : '搜索结果'} aria-busy={!commands && pending}>
      {commands ? visibleActions.map((action, i) =>
        <div className="palette-option" id={`${list}-${i}`} key={action.label} role="option" aria-selected={i === index} onClick={() => choose(i)}>
          <Terminal /><span className="option-main">{action.label}</span>{action.key && <kbd>{action.key}</kbd>}
        </div>
      ) : result?.results.map((hit, i) =>
        <div className="palette-option" id={`${list}-${i}`} key={hit.docId} role="option" aria-selected={i === index} onClick={() => choose(i)}>
          <FileText /><span className="option-main"><strong className="truncate">{hit.name}</strong>
            <small className="truncate">{hit.rootName} / {hit.relPath}</small>
            {hit.matches[0] && <span className="result-snippet truncate">{hit.matches[0].line}</span>}
          </span>
          {hit.matches[0] && <span className="row-count">L{hit.matches[0].lineNumber}</span>}
        </div>
      )}
      {!count && <p className="panel-empty" role={error ? 'alert' : 'status'}>{commands ? '没有匹配的命令' : error || (pending ? '正在搜索…' : '没有匹配的文档')}</p>}
    </div>
    <footer className="palette-footer">
      <span><ArrowUp /><ArrowDown /> 选择 <CornerDownLeft /> 打开</span>
      <span>{commands ? `${count} 条命令` : result ? `${result.totalDocs} 篇文档${result.truncated ? ' · 部分结果' : ''}` : '全文搜索'}</span>
    </footer>
  </Dialog>
}
