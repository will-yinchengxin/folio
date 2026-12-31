import { FilePlus2, FolderPlus, Search } from 'lucide-react'
import { lazy, Suspense, useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { EditorView } from '@codemirror/view'
import { MarkdownReader } from '../features/reader/MarkdownReader'
import { createScrollSync, type EditorActivity, type ScrollSyncController } from '../features/reader/scrollSync'
import type { ViewportHandoff } from '../store/documentMemory'
import { useWorkbench, useWorkbenchStore } from '../store/workbenchStore'
import { isExternalDoc } from '../types/api'
import type { ContentTarget, TreeTarget, ViewMode } from '../types/ui'
import { documentDirectory, renderDocument } from '../utils/document'
import { useDocumentPreview } from './DocumentPreview'

const CodeMirrorEditor = lazy(async () => ({
  default: (await import('../features/editor/CodeMirrorEditor')).CodeMirrorEditor,
}))

interface ModeHandoff {
  docId: string
  view: ViewMode
  editor: ViewportHandoff | null
  reader: ViewportHandoff | null
  initialDriver: 'editor' | 'reader'
  consumedJump?: number
}

export function StageCanvas({ newTarget }: { newTarget: TreeTarget | null }) {
  const tab = useWorkbench(state => state.tabs.find(item => item.id === state.activeDocId))
  const view = useWorkbench(state => state.view)
  const { content, preview, stats } = useDocumentPreview()
  const [editor, setEditor] = useState<EditorView | null>(null)
  const [reader, setReader] = useState<HTMLDivElement | null>(null)
  const [handoff, setHandoff] = useState<ModeHandoff | null>(null)
  const sequence = useRef(0)
  const editorJump = useRef<ContentTarget | null>(null)
  const readerJump = useRef<ContentTarget | null>(null)
  const controller = useRef<ScrollSyncController | null>(null)
  const report = useWorkbench(state => state.setVisibleLine)
  const store = useWorkbenchStore()
  const setModal = useWorkbench(state => state.setModal)
  const jump = useWorkbench(state => state.jump)
  const position = handoff?.docId === tab?.id && handoff?.view === view ? handoff : null
  const target = jump?.docId === tab?.id && jump?.sequence !== position?.consumedJump ? jump : null
  const latest = useRef({ preview, position, store, stats })
  useLayoutEffect(() => { latest.current = { preview, position, store, stats } }, [preview, position, store, stats])
  const onEditorJump = useCallback((target: ContentTarget) => { editorJump.current = target }, [])
  const onReaderJump = useCallback((target: ContentTarget) => { readerJump.current = target }, [])
  const onView = useCallback((view: EditorView | null) => {
    if (!view) editorJump.current = null
    setEditor(view)
    if (view) setHandoff(prior => prior?.editor ? { ...prior, editor: null } : prior)
  }, [])
  const onReader = useCallback((reader: HTMLDivElement | null) => {
    if (!reader) readerJump.current = null
    setReader(reader)
  }, [])

  useLayoutEffect(() => store.subscribe((next, previous) => {
    if (next.activeDocId !== previous.activeDocId) {
      setHandoff(null)
      return
    }
    const docId = previous.activeDocId
    if (!docId || docId !== tab?.id || next.view === previous.view) return
    const fromReader = previous.view === 'read'
    const request = previous.jump?.docId === docId ? previous.jump : null
    const consumed = request && (request.sequence === latest.current.position?.consumedJump ||
      ((previous.view === 'read' || editorJump.current === request) &&
       (previous.view === 'edit' || readerJump.current === request)))
    // Until all required panes have landed, the old pixels still describe the previous location.
    let line: number | undefined
    if (request && !consumed) line = request.line
    else if (reader || editor?.scrollDOM.clientHeight) line = controller.current?.sampleLine()
    else if (fromReader) line = store.documentMemory.reading.get(docId)?.line
    const anchor = line === undefined ? null : { line, sequence: ++sequence.current }
    setHandoff(prior => ({
      docId,
      view: next.view,
      editor: next.view === 'read' || editor ? null : fromReader ? anchor : prior?.editor ?? null,
      reader: next.view === 'edit' ? null : anchor,
      initialDriver: fromReader || (!editor && !!prior?.editor) ? 'reader' : 'editor',
      consumedJump: consumed ? request.sequence : prior?.consumedJump,
    }))
  }), [store, tab?.id, editor, reader])

  useLayoutEffect(() => {
    if (!editor && !reader) return
    const sync = createScrollSync(editor, reader, report, {
      initialDriver: editor && reader ? latest.current.position?.initialDriver ?? 'editor' : editor ? 'editor' : 'reader',
      initialReaderLine: latest.current.position?.reader?.line,
      totalLines: () => latest.current.stats.lines,
      isCurrent: () => {
        const { store, preview } = latest.current
        const state = store.getState()
        return state.activeDocId === preview.id && state.tabs.find(item => item.id === preview.id)?.text === preview.text
      },
    })
    controller.current = sync
    return () => {
      controller.current = null
      sync.dispose()
    }
  }, [editor, reader, report])
  useLayoutEffect(() => {
    if (!target) return
    controller.current?.notifyJump(target.line)
  }, [target, editor, reader])
  useLayoutEffect(() => {
    controller.current?.updatePreview(content)
  }, [editor, reader, content, preview])
  const onActivity = useCallback((kind: EditorActivity) => controller.current?.notifyEditorActivity(kind), [])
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
  return <div className="stage">
    <section className={`stage-canvas view-${view}`} id="folio-canvas" role="tabpanel" aria-labelledby={`folio-tab-${activeIndex}`}>
      {view !== 'read' && <Suspense fallback={<div className="canvas-editor panel-empty" role="status">正在打开编辑器…</div>}>
        <CodeMirrorEditor key={tab.id + ':' + (tab.editorRevision ?? 0)} doc={tab.document.doc} value={tab.text}
          revision={tab.editorRevision} jump={target} onJumpApplied={onEditorJump} view={editor} onView={onView}
          initialLine={position?.editor} onActivity={onActivity} />
      </Suspense>}
      {content && <MarkdownReader key={'reader-' + tab.id} docId={tab.id} content={content}
        text={preview.text} totalLines={stats.lines} jump={preview.text === tab.text ? target : null}
        onJumpApplied={onReaderJump} onReader={onReader} initialLine={position?.reader} />}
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
      const { tabs, roots, assetUrl } = store.getState()
      const tab = tabs.find(item => item.id === docId)
      const doc = tab?.document?.doc
      if (!tab || !doc) return
      const version = ++revision
      const content = renderDocument(tab.text, doc.kind, {
        ext: doc.ext, documentDir: documentDirectory(doc, roots), allowCentralizedAssets: !isExternalDoc(doc),
        assetUrl: path => assetUrl(docId, path),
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
