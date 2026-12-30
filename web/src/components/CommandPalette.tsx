import { THEME_CATALOG } from '../theme/catalog'
import { ArrowDown, ArrowUp, ChevronRight, CornerDownLeft, FileText, Search, Terminal } from 'lucide-react'
import { useEffect, useId, useMemo, useState } from 'react'
import { errorMessage, useWorkbench, useWorkbenchStore } from '../store/workbenchStore'
import type { SearchMatch, SearchQuery, SearchResult } from '../types/api'
import type { TreeTarget } from '../types/ui'
import { exportTab, printTab, shareActions } from '../utils/exportActions'
import { Dialog } from './Dialog'

export function parseSearch(input: string, filters: Omit<SearchQuery, 'query'> = {}): SearchQuery {
  const next = { ...filters }
  const query = input.replace(/(?:^|\s)(root|kind|tag|ext):(?:"([^"]+)"|([^\s"]+))/g, (_match, key: string, quoted: string | undefined, bare: string | undefined) => {
    next[key === 'root' ? 'rootId' : key as 'kind' | 'tag' | 'ext'] = quoted ?? bare
    return ' '
  }).trim().replace(/\s+/g, ' ')
  return { ...next, query }
}

export function searchHighlighter(query: string) {
  const terms = [...new Set(query.split(/\s+/).filter(Boolean))].sort((a, b) => b.length - a.length)
  const escaped = terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const pattern = escaped.length ? new RegExp(`(${escaped.join('|')})`, 'giu') : null
  return (text: string) => pattern ? text.split(pattern).map((part, index) =>
    index % 2 ? <mark key={index}>{part}</mark> : part) : text
}

export function CommandPalette({ close, newTarget, manageDefaults = false }: { close: () => void; newTarget: TreeTarget | null; manageDefaults?: boolean }) {
  const store = useWorkbenchStore()
  const roots = useWorkbench(state => state.roots)
  const tags = useWorkbench(state => state.tags)
  const types = useWorkbench(state => state.docTypes)
  const search = useWorkbench(state => state.search)
  const ready = useWorkbench(state => state.ready)
  const zenMode = useWorkbench(state => state.zenMode)
  const tab = useWorkbench(state => state.tabs.find(item => item.id === state.activeDocId))
  const [input, setInput] = useState('')
  const [rootId, setRoot] = useState('')
  const [kind, setKind] = useState('')
  const [tag, setTag] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [selected, setSelected] = useState(0)
  const [result, setResult] = useState<SearchResult | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const list = useId()
  const commands = input.trimStart().startsWith('>')
  const parsed = parseSearch(input, { rootId: rootId || undefined, kind: kind || undefined, tag: tag || undefined })
  const rootFilter = roots.find(root => root.name === parsed.rootId)?.id ?? parsed.rootId
  const { query, kind: kindFilter, tag: tagFilter, ext } = parsed

  const highlight = useMemo(() => searchHighlighter(query), [query])

  useEffect(() => {
    if (commands) return
    const controller = new AbortController()
    setSelected(0)
    setExpanded(new Set())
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
    { label: '打开今日笔记', alias: 'daily note today journal', key: '⌘⇧D', enabled: ready, run: () => { void state.openDailyNote() } },
    { label: '挂载目录', alias: 'mount folder', enabled: true, run: () => state.setModal({ type: 'mount' }) },
    { label: '管理默认打开方式…', alias: 'default apps file associations finder', enabled: manageDefaults,
      run: () => state.setModal({ type: 'prefs', tab: 'defaultApps' }) },
    { label: '打包导出工作区 / 目录…', alias: 'bundle package zip export', enabled: ready, run: () => state.setModal({ type: 'bundle-export' }) },
    { label: '导入 Folio 分享包…', alias: 'bundle package zip import', enabled: ready, run: () => state.setModal({ type: 'bundle-import' }) },
    { label: '保存文档', alias: 'save', key: '⌘S', enabled: !!tab?.dirty && !tab.orphaned && !activeDoc?.readOnly, run: () => { if (tab) void state.save(tab.id) } },
    ...(tab && activeDoc ? shareActions(tab.id, activeDoc.kind, store.getState) : []).map(action => ({
      ...action, run: () => { void action.run().catch(error => state.notify(errorMessage(error))) },
    })),
    { label: '导出 HTML', alias: 'export html', enabled: !!activeDoc, run: () => {
      if (tab) void exportTab(tab.id, store.getState)
    } },
    { label: '打印或保存 PDF', alias: 'print pdf', enabled: !!activeDoc, run: () => { if (tab) void printTab(tab.id, store.getState) } },
    { label: zenMode ? '退出专注模式' : '切换专注模式', alias: 'zen focus', key: '⌘⇧F', enabled: true, run: state.toggleZenMode },
    { label: '切换文件侧栏', alias: 'toggle sidebar', key: '⌘B', enabled: true, run: () => state.togglePanel('sidebar') },
    { label: '切换检查器', alias: 'toggle inspector', key: '⌘\\', enabled: true, run: () => state.togglePanel('inspector') },
    { label: '打开图片库', alias: 'assets images gallery', enabled: true, run: () => state.setRail('assets') },
    { label: '打开待办面板', alias: 'tasks todo checklist', enabled: true, run: () => state.setRail('tasks') },
    { label: '清理未引用图片', alias: 'cleanup unused images assets', enabled: true, run: () => { void state.cleanupAssets('trash_unreferenced').catch(error => state.notify(errorMessage(error))) } },
    { label: '打开回收站', alias: 'trash', enabled: true, run: () => state.setRail('trash') },
    ...THEME_CATALOG.map(({ id, label }) => ({ label: `切换主题：${label}`, alias: `theme ${id}`, enabled: true, run: () => state.setPrefs({ theme: id }) })),
    { label: '快捷键速查', alias: 'shortcuts keyboard help', key: '⌘/', enabled: true, run: () => state.setModal({ type: 'shortcuts' }) },
    { label: '偏好设置', alias: 'preferences settings', enabled: true, run: () => state.setModal({ type: 'prefs' }) },
    { label: '切换阅读视图', alias: 'read', key: '⌘1', enabled: !!tab, run: () => state.setView('read') },
    { label: '切换编辑视图', alias: 'edit', key: '⌘2', enabled: !!tab, run: () => state.setView('edit') },
    { label: '切换分栏视图', alias: 'split', key: '⌘3', enabled: !!tab, run: () => state.setView('split') },
  ]
  const commandTerm = input.trimStart().slice(1).trim().toLocaleLowerCase()
  const visibleActions = actions.filter(action => action.enabled && `${action.label} ${action.alias}`.toLocaleLowerCase().includes(commandTerm))
  const rows = result?.results.flatMap(hit => {
    const row = (match: SearchMatch | undefined, primary: boolean) => ({ hit, match, primary })
    return [row(hit.matches[0], true), ...(expanded.has(hit.docId) ? hit.matches.slice(1).map(match => row(match, false)) : [])]
  }) ?? []
  const count = commands ? visibleActions.length : rows.length
  const index = Math.min(selected, Math.max(count - 1, 0))
  useEffect(() => {
    document.getElementById(`${list}-${index}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [list, index])

  function toggleMatches(docId: string, position: number, show: boolean) {
    setExpanded(previous => {
      const next = new Set(previous)
      if (show) next.add(docId)
      else next.delete(docId)
      return next
    })
    setSelected(position)
  }

  function choose(position: number) {
    if (commands) {
      const action = visibleActions[position]
      if (!action) return
      close()
      action.run()
    } else {
      const row = rows[position]
      if (!row) return
      close()
      void state.openDoc(row.hit.docId, row.match?.lineNumber)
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
          else if (!commands && event.altKey && (event.key === 'ArrowRight' || event.key === 'ArrowLeft')) {
            const row = rows[index]
            if (row && row.hit.matches.length > 1) {
              event.preventDefault()
              toggleMatches(row.hit.docId, rows.findIndex(item => item.hit.docId === row.hit.docId), event.key === 'ArrowRight')
            }
          }
        }} />
      <button type="button" className="escape-key" onClick={close} aria-label="关闭搜索" data-tooltip="关闭搜索" data-tooltip-shortcut="Esc"><kbd>Esc</kbd></button>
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
      ) : rows.map(({ hit, match, primary }, i) => {
        const label = expanded.has(hit.docId) ? '收起其他命中' : '展开其他命中'
        return <div key={`${hit.docId}-${primary ? 'doc' : match?.lineNumber}`} className="search-result-row" role="presentation">
          <div className={`palette-option ${primary ? '' : 'search-match-row'}`} id={`${list}-${i}`}
            role="option" aria-selected={i === index}
            aria-keyshortcuts={primary && hit.matches.length > 1 ? 'Alt+ArrowRight Alt+ArrowLeft' : undefined}
            onClick={() => choose(i)}>
            {primary && <FileText />}
            <span className="option-main">
              {primary && <><strong className="truncate">{highlight(hit.name)}</strong>
                <small className="truncate">{hit.rootName} / {highlight(hit.relPath)}</small></>}
              {match && <span className="result-snippet truncate">{highlight(match.line)}</span>}
              {match?.sectionTitle && <small className="result-section truncate">{highlight(match.sectionTitle)}</small>}
            </span>
            <span className="result-meta">
              {primary && query && (hit.matchCount > 0 || hit.filenameMatch) &&
                <span className="row-count">{hit.matchCount > 0 ? `${hit.matchCount} 处匹配` :
                  query.toLowerCase().split(/\s+/).every(word => hit.name.toLowerCase().includes(word)) ? '文件名匹配' : '路径匹配'}</span>}
              {match && <span className="row-count">L{match.lineNumber}</span>}
            </span>
            {primary && hit.matches.length > 1 && <span className="icon-button result-expand" aria-hidden="true"
              data-expanded={expanded.has(hit.docId) || undefined}
              data-tooltip={label} data-tooltip-shortcut={expanded.has(hit.docId) ? '⌥←' : '⌥→'}
              onMouseDown={event => event.preventDefault()} onClick={event => {
                event.stopPropagation()
                toggleMatches(hit.docId, i, !expanded.has(hit.docId))
              }}><ChevronRight /></span>}
          </div>
        </div>
      })}
    </div>
    {!count && <p className="panel-empty" role={error ? 'alert' : 'status'}>{commands ? '没有匹配的命令' : error || (pending ? '正在搜索…' : '没有匹配的文档')}</p>}
    <footer className="palette-footer">
      <span><ArrowUp /><ArrowDown /> 选择 <CornerDownLeft /> 打开{!commands && (rows[index]?.hit.matches.length ?? 0) > 1 && ' · ⌥→ / ⌥← 展开或收起命中'}</span>
      <span>{commands ? `${count} 条命令` : result ? `${result.totalDocs} 篇文档${result.truncated ? ' · 部分结果' : ''}` : '全文搜索'}</span>
    </footer>
  </Dialog>
}
