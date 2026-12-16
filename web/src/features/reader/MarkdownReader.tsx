import { memo, useLayoutEffect, useMemo, useState, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { useWorkbenchStore } from '../../store/workbenchStore'
import type { ContentTarget } from '../../types/ui'
import { toggleTask } from './markdownPipeline'
import { MermaidBlock } from './MermaidBlock'
import { ReaderFind } from './ReaderFind'
import { ReaderActions } from './ReaderActions'
import type { RenderedDocument } from '../../utils/document'
import { interpolate, previewAnchors } from './scrollSync'
import { copyText } from '../../utils/clipboard'

export const MarkdownReader = memo(function MarkdownReader({ content, text, docId, jump, onReader }: {
  content: RenderedDocument; text: string; docId: string; jump: ContentTarget | null; onReader(el: HTMLDivElement | null): void
}) {
  const { html } = content
  const store = useWorkbenchStore()
  const [article, setArticle] = useState<HTMLElement | null>(null)
  const [charts, setCharts] = useState<{ node: HTMLElement; code: string }[]>([])
  const markup = useMemo(() => ({ __html: html }), [html])
  useLayoutEffect(() => {
    const targets = article?.querySelectorAll<HTMLElement>('.mermaid-block') ?? []
    setCharts(Array.from(targets, node => {
      const code = node.textContent ?? ''
      node.replaceChildren()
      return { node, code }
    }))
  }, [article, html])
  useLayoutEffect(() => {
    const reader = article?.parentElement
    if (jump && reader) reader.scrollTop = interpolate(previewAnchors(reader), jump.line, 'line')
  }, [article, jump])
  function click(e: MouseEvent<HTMLElement>) {
    if (!(e.target instanceof Element)) return
    const state = store.getState()
    const link = e.target.closest<HTMLElement>('[data-wikilink]')?.dataset.wikilink
    if (link) void state.resolveLink(docId, link)
    const pre = e.target.closest('.copy-code')?.closest('pre')
    if (pre) void copyText((pre.querySelector('code')?.textContent ?? '').replace(/\n$/, ''), state.notify)
    const input = e.target.closest<HTMLInputElement>('input[data-task-line]')
    if (!input) return
    const tab = state.tabs.find(t => t.id === docId)
    if (!tab?.document || tab.document.doc.readOnly || tab.text !== text || tab.externalChanged ||
      tab.saving || tab.inline || state.changingTree) {
      e.preventDefault()
      return
    }
    const next = toggleTask(text, Number(input.dataset.taskLine))
    if (next === text) { e.preventDefault(); return }
    void state.commitText(docId, text, next, '已保存任务')
  }
  return <div className="reader-pane">
    <ReaderFind article={article} html={html} />
    <div className="canvas-reader" ref={onReader}>
      <article className="document-body" ref={setArticle} onClick={click} dangerouslySetInnerHTML={markup} />
      {article && <ReaderActions article={article} content={content} docId={docId} text={text} />}
      {charts.map(({ node, code }, i) => createPortal(<MermaidBlock code={code} />, node, String(i)))}
    </div>
  </div>
})
