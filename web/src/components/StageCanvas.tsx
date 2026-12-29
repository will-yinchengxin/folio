import { FilePlus2, FolderPlus, Search } from 'lucide-react'
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { EditorView } from '@codemirror/view'
import { MarkdownReader } from '../features/reader/MarkdownReader'
import { connectScroll } from '../features/reader/scrollSync'
import { useWorkbench, useWorkbenchStore } from '../store/workbenchStore'
import type { TreeTarget } from '../types/ui'
import { renderDocument } from '../utils/document'
import { useDocumentPreview } from './DocumentPreview'

const CodeMirrorEditor = lazy(async () => ({
  default: (await import('../features/editor/CodeMirrorEditor')).CodeMirrorEditor,
}))

export function StageCanvas({ newTarget }: { newTarget: TreeTarget | null }) {
  const tab = useWorkbench(state => state.tabs.find(item => item.id === state.activeDocId))
  const view = useWorkbench(state => state.view)
  const { content, preview } = useDocumentPreview()
  const [editor, setEditor] = useState<EditorView | null>(null)
  const [reader, setReader] = useState<HTMLDivElement | null>(null)
  const report = useWorkbench(state => state.setVisibleLine)
  const store = useWorkbenchStore()
  useLayoutEffect(() => connectScroll(editor, reader, report, {
    preview: content, isCurrent: () => {
      const state = store.getState()
      return state.activeDocId === preview.id && state.tabs.find(item => item.id === preview.id)?.text === preview.text
    },
  }), [editor, reader, report, content, preview, store])
  const setModal = useWorkbench(state => state.setModal)
  const jump = useWorkbench(state => state.jump)
  useEffect(() => { report(jump?.docId === tab?.id ? jump?.line ?? 1 : 1) }, [tab?.id, jump, report])
  const retryDoc = useWorkbench(state => state.retryDoc)
  const activeIndex = useWorkbench(state => state.tabs.findIndex(item => item.id === tab?.id))
  if (!tab) return <section className="stage-empty">
    <div className="empty-content empty-welcome">
      <img className="empty-mark" src="/logo.png" width="52" height="52" alt="" />
      <h1>你的 Folio 工作台</h1>
      <p>打开一篇文档，或从一份新笔记开始。</p>
      <div className="empty-actions">
        <button type="button" className="empty-action" onClick={() => setModal({ type: 'palette' })}><Search /> 查找文档 <kbd>⌘ K</kbd></button>
        <button type="button" className="empty-action" disabled={!newTarget} onClick={() => { if (newTarget) setModal({ type: 'create', target: newTarget }) }}><FilePlus2 /> 新建文档</button>
        <button type="button" className="empty-action" onClick={() => setModal({ type: 'mount' })}><FolderPlus /> 挂载目录</button>
      </div>
    </div>
  </section>
  if (!tab.document) return <section className="stage-empty" id="folio-canvas" role="tabpanel" aria-labelledby={`folio-tab-${activeIndex}`}>
    {tab.error ? <div className="empty-content"><p role="alert">{tab.error}</p>
      <button type="button" className="button" onClick={() => void retryDoc(tab.id)}>重试</button></div> : <p role="status">正在打开文档…</p>}
  </section>
  const target = jump?.docId === tab.id ? jump : null
  return <div className="stage">
    <section className={`stage-canvas view-${view}`} id="folio-canvas" role="tabpanel" aria-labelledby={`folio-tab-${activeIndex}`}>
      {view !== 'read' && <Suspense fallback={<div className="canvas-editor panel-empty" role="status">正在打开编辑器…</div>}>
        <CodeMirrorEditor key={tab.id + ':' + (tab.editorRevision ?? 0)} doc={tab.document.doc} value={tab.text} revision={tab.editorRevision} jump={target} view={editor} onView={setEditor} />
      </Suspense>}
      {content && <MarkdownReader key={'reader-' + tab.id} docId={tab.id} content={content}
        text={preview.text} jump={preview.text === tab.text ? target : null} onReader={setReader} />}
      {view === 'edit' && <PrintDocument key={tab.id} docId={tab.id} />}
    </section>
  </div>
}

function PrintDocument({ docId }: { docId: string }) {
  const store = useWorkbenchStore()
  const article = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const element = article.current!
    let revision = 0
    // Browser-initiated printing in edit mode has no mounted reader.
    const prepare = () => {
      if (element.closest('.workbench')?.querySelector(':scope > .print-only')) return
      const { tabs, assetUrl } = store.getState()
      const tab = tabs.find(item => item.id === docId)
      const doc = tab?.document?.doc
      if (!tab || !doc) return
      const version = ++revision
      const content = renderDocument(tab.text, doc.kind, {
        ext: doc.ext, assetUrl: path => assetUrl(docId, path),
      })
      element.innerHTML = content.html
      void content.enhanced?.then(result => {
        if (element.isConnected && version === revision) element.innerHTML = result.html
      })
    }
    const clear = () => { revision++; element.replaceChildren() }
    window.addEventListener('beforeprint', prepare)
    window.addEventListener('afterprint', clear)
    return () => {
      window.removeEventListener('beforeprint', prepare)
      window.removeEventListener('afterprint', clear)
      clear()
    }
  }, [store, docId])
  return <article ref={article} className="document-body print-only" hidden />
}
