import { AlignLeft, FileText, Link2, PanelRightClose } from 'lucide-react'
import { displayExternalPath, documentName, useWorkbench } from '../store/workbenchStore'
import { isExternalDocId } from '../types/api'
import { useShallow } from 'zustand/react/shallow'
import { useDocumentPreview } from './DocumentPreview'
import { OutlinePanel } from '../features/outline/OutlinePanel'
import { ResizeHandle } from './ResizeHandle'

const tabs = [
  { id: 'outline', label: '大纲', Icon: AlignLeft },
  { id: 'backlinks', label: '反向链接', Icon: Link2 },
  { id: 'info', label: '信息', Icon: FileText },
] as const
export function InspectorPanel({ compact }: { compact: boolean }) {
  const { headings, preview, stats } = useDocumentPreview()
  const tab = useWorkbench(useShallow(state => {
    const active = state.tabs.find(item => item.id === state.activeDocId)
    return active && { id: active.id, document: active.document, text: preview.text, saving: active.saving,
      externalChanged: active.externalChanged, inline: active.inline, pendingOrder: active.pendingOrder }
  }))
  const current = useWorkbench(state => state.tabs.find(item => item.id === state.activeDocId)?.text === preview.text)
  const prefs = useWorkbench(state => state.prefs)
  const zenMode = useWorkbench(state => state.zenMode)
  const compactPanel = useWorkbench(state => state.compactPanel)
  const togglePanel = useWorkbench(state => state.togglePanel)
  const setPrefs = useWorkbench(state => state.setPrefs)
  const openDoc = useWorkbench(state => state.openDoc)
  const docTypes = useWorkbench(state => state.docTypes)
  if (!prefs.outlineOpen && (!compact || compactPanel !== 'inspector')) return <aside id="folio-inspector" hidden />
  const external = isExternalDocId(tab?.id)
  const selected = external && prefs.inspectorTab === 'backlinks' ? 'outline' : prefs.inspectorTab
  const result = tab?.document
  const doc = result?.doc
  return <aside id="folio-inspector" className="inspector panel" hidden={compact && compactPanel !== 'inspector'} inert={zenMode} aria-hidden={zenMode || undefined} aria-label="检查器">
    <ResizeHandle panel="inspector" width={prefs.inspectorWidth} onCommit={inspectorWidth => setPrefs({ inspectorWidth })} />
    <div className="panel-heading">
      <h2>检查器</h2>
      <button type="button" className="icon-button" data-drawer-close data-tooltip="隐藏检查器" data-tooltip-shortcut="⌘\" aria-label="隐藏检查器" onClick={() => togglePanel('inspector')}><PanelRightClose /></button>
    </div>
    <div className="inspector-tabs" aria-label="检查器视图">
      {tabs.filter(({ id }) => !external || id !== 'backlinks').map(({ id, label, Icon }) => <button key={id} type="button" aria-pressed={selected === id}
        onClick={() => setPrefs({ inspectorTab: id })}><Icon />{label}
        {id === 'backlinks' && !!result?.backlinks.length && <span className="row-count">{result.backlinks.length}</span>}</button>)}
    </div>
    <div className="panel-scroll inspector-content">
      {!tab || !result || !doc ? <p className="panel-empty">打开文档以查看详情</p> : <>
        {selected === 'outline' && <OutlinePanel key={tab.id} tab={tab} sections={headings} current={current} />}
        {selected === 'backlinks' && (result.backlinks.length ? <ul className="backlink-list">
          {result.backlinks.map((link, index) => <li key={`${link.docId}:${link.lineNumber}:${index}`}><button type="button" className="backlink"
            onClick={() => void openDoc(link.docId, link.lineNumber)}>
            <strong className="truncate">{link.name}</strong>
            <span className="truncate">{link.line}</span>
            <small className="truncate">{link.rootName} / {link.relPath} · {link.lineNumber}</small>
          </button></li>)}
        </ul> : <p className="panel-empty">暂无指向此文档的链接</p>)}
        {selected === 'info' && <>
          <dl className="document-info">
            <dt>名称</dt><dd>{documentName(tab)}</dd>
            {external && doc.externalPath && <><dt>路径</dt><dd className="external-document-info-path">{displayExternalPath(doc.externalPath)}</dd></>}
            <dt>类型</dt><dd>{docTypes.find(type => type.kind === doc.kind)?.label ?? doc.kind}</dd>
            <dt>大小</dt><dd>{new Intl.NumberFormat('zh-CN').format(doc.size)} B</dd>
            <dt>行数</dt><dd>{stats.lines}</dd>
            <dt>文字</dt><dd>{stats.words}</dd>
            <dt>修改时间</dt><dd>{new Date(doc.mtimeMs).toLocaleString()}</dd>
          </dl>
          {!!Object.keys(result.metadata.frontmatter).length && <section className="metadata-section">
            <h3>Frontmatter</h3>
            <dl className="document-info">
              {Object.entries(result.metadata.frontmatter).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{typeof value === 'string' ? value : JSON.stringify(value)}</dd></div>)}
            </dl>
          </section>}
          {!!result.metadata.tags.length && <section className="metadata-section">
            <h3>标签</h3><div className="metadata-tags">{result.metadata.tags.map(tag => <span key={tag}>#{tag}</span>)}</div>
          </section>}
        </>}
      </>}
    </div>
  </aside>
}
