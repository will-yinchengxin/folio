import { memo, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { useWorkbenchStore } from '../../store/workbenchStore'
import type { ContentTarget } from '../../types/ui'
import { toggleTask } from './markdownPipeline'
import { MermaidBlock } from './MermaidBlock'
import { ReaderFind } from './ReaderFind'
import { ReaderActions } from './ReaderActions'
import type { RenderedDocument } from '../../utils/document'
import { interpolate, previewAnchors } from './scrollSync'
import { ImageLightbox, type LightboxImage } from '../../components/ImageLightbox'
import { copyText } from '../../utils/clipboard'

export const MarkdownReader = memo(function MarkdownReader({ content, text, docId, jump, onReader }: {
  content: RenderedDocument; text: string; docId: string; jump: ContentTarget | null; onReader(el: HTMLDivElement | null): void
}) {
  const { html } = content
  const jumpSequence = useRef<number>(undefined)
  const store = useWorkbenchStore()
  const [enhancement, setEnhancement] = useState(0)
  const [article, setArticle] = useState<HTMLElement | null>(null)
  const [charts, setCharts] = useState<{ node: HTMLElement; code: string }[]>([])
  const [lightbox, setLightbox] = useState<{ images: LightboxImage[]; initialIndex: number } | null>(null)
  const markup = useMemo(() => ({ __html: html }), [html])
  useLayoutEffect(() => {
    if (!article || !content.enhanced) return
    let active = true
    void content.enhanced.then(result => {
      if (!active || !article.isConnected || result === content) return
      const rendered = document.createElement('template')
      rendered.innerHTML = result.html
      // Keep code controls, reader actions, focus and scrolling in the existing DOM.
      const targets = new Map(Array.from(article.querySelectorAll<HTMLElement>('[data-reader-id]'),
        node => [node.dataset.readerId, node]))
      for (const node of rendered.content.querySelectorAll<HTMLElement>('[data-reader-id]')) {
        const target = targets.get(node.dataset.readerId)
        if (!target || target.tagName !== node.tagName) continue
        target.className = node.className
        if (target.innerHTML !== node.innerHTML) target.replaceChildren(...node.childNodes)
      }
      setEnhancement(version => version + 1)
    })
    return () => { active = false }
  }, [article, content])
  useLayoutEffect(() => {
    const targets = article?.querySelectorAll<HTMLElement>('.mermaid-block') ?? []
    setCharts(Array.from(targets, node => {
      const code = node.textContent ?? ''
      node.replaceChildren()
      return { node, code }
    }))
  }, [article, html])
  useLayoutEffect(() => {
    if (!article) return
    const frames = Array.from(article.querySelectorAll<HTMLElement>('.table-scroll, .katex-display'))
    const update = () => {
      for (const frame of frames) {
        const overflow = frame.scrollWidth > frame.clientWidth
        frame.toggleAttribute('data-overflow', overflow)
        if (overflow) {
          frame.tabIndex = 0
          frame.setAttribute('role', 'region')
          frame.setAttribute('aria-label', frame.classList.contains('table-scroll') ? '表格，可横向滚动' : '公式，可横向滚动')
        } else {
          frame.removeAttribute('tabindex')
          frame.removeAttribute('role')
          frame.removeAttribute('aria-label')
        }
      }
    }
    update()
    if (!frames.length || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    frames.forEach(frame => {
      observer.observe(frame)
      if (frame.firstElementChild) observer.observe(frame.firstElementChild)
    })
    return () => observer.disconnect()
  }, [article, html, enhancement])
  useLayoutEffect(() => {
    const reader = article?.parentElement
    if (!reader) return
    const reading = store.documentMemory.reading
    const saved = reading.get(docId)
    jumpSequence.current = saved?.jumpSequence
    reader.scrollTop = saved?.top ?? 0
    const epoch = store.getState().bootstrapEpoch
    return () => {
      if (store.getState().bootstrapEpoch === epoch && store.getState().tabs.some(tab => tab.id === docId)) {
        reading.set(docId, { top: reader.scrollTop, jumpSequence: jumpSequence.current })
      }
    }
  }, [article, docId, store])
  useLayoutEffect(() => {
    const reader = article?.parentElement
    if (!reader || !jump || jumpSequence.current === jump.sequence) return
    jumpSequence.current = jump.sequence
    reader.scrollTop = interpolate(previewAnchors(reader), jump.line, 'line')
  }, [article, jump])
  function openImage(trigger: HTMLImageElement) {
    const candidates = Array.from(article?.querySelectorAll<HTMLImageElement>('img[src]') ?? [])
    const initialIndex = candidates.indexOf(trigger)
    if (initialIndex < 0) return
    trigger.focus({ preventScroll: true })
    setLightbox({ initialIndex, images: candidates.map(img => {
      const rawRef = img.dataset.assetSrc
      const alt = img.alt || '截图'
      return {
        src: img.src,
        alt,
        markdownRef: rawRef ? `![${alt.replace(/[\\[\]]/g, '\\$&')}](${/[\s()<>]/.test(rawRef) ? `<${rawRef}>` : rawRef})` : undefined,
        meta: img.naturalWidth && img.naturalHeight ? `${img.naturalWidth} × ${img.naturalHeight}` : undefined,
      }
    }) })
  }
  function keyDown(event: KeyboardEvent<HTMLElement>) {
    if (!(event.target instanceof HTMLElement) || (event.key !== 'Enter' && event.key !== ' ')) return
    if (event.target.closest('[data-task-feedback]')) {
      event.preventDefault()
      store.getState().notify('当前文档为只读，无法勾选任务。')
      return
    }
    if (!(event.target instanceof HTMLImageElement)) return
    event.preventDefault()
    openImage(event.target)
  }
  function click(e: MouseEvent<HTMLElement>) {
    if (!(e.target instanceof Element)) return
    const state = store.getState()
    if (e.target instanceof HTMLImageElement) {
      e.preventDefault()
      openImage(e.target)
      return
    }
    const link = e.target.closest<HTMLElement>('[data-wikilink]')?.dataset.wikilink
    if (link) void state.resolveLink(docId, link)
    const button = e.target.closest<HTMLButtonElement>('button')
    const pre = button?.closest<HTMLPreElement>('pre.reader-code')
    if (pre && button?.classList.contains('copy-code')) {
      const source = pre.classList.contains('code-document') ? text :
        (pre.querySelector('code')?.textContent ?? '').replace(/\n$/, '')
      void copyText(source, message => {
        if (message === '已复制') button.textContent = message
        else state.notify(message)
      })
    }
    if (pre && button?.classList.contains('code-fold')) {
      const expanded = pre.dataset.collapsed === 'true'
      pre.dataset.collapsed = String(!expanded)
      button.setAttribute('aria-expanded', String(expanded))
      button.textContent = expanded ? '收起' : `展开全部 (${button.dataset.lineCount} 行)`
      if (!expanded) pre.querySelector('code')?.scrollTo?.({ top: 0 })
    }
    const input = e.target.closest<HTMLInputElement>('input[data-task-line]')
    if (e.target.closest('[data-task-feedback]')) {
      e.preventDefault()
      state.notify('当前文档为只读，无法勾选任务。')
      return
    }
    if (!input) return
    const tab = state.tabs.find(t => t.id === docId)
    const blocked = !tab?.document ? '文档尚未加载。' :
      tab.document.doc.readOnly ? '当前文档为只读，无法勾选任务。' :
      tab.externalChanged ? '磁盘版本有冲突，请先处理差异。' :
      tab.saving ? '文档正在保存，请稍后再试。' :
      tab.text !== text ? '预览正在更新，请稍后再勾选任务。' :
      tab.inline ? '请先保存或取消段落编辑。' :
      state.changingTree ? '文件操作正在进行，请稍后再试。' : ''
    if (blocked) {
      e.preventDefault()
      state.notify(blocked)
      return
    }
    const next = toggleTask(text, Number(input.dataset.taskLine))
    if (next === text) { e.preventDefault(); return }
    void state.commitText(docId, text, next, '已保存任务')
  }
  return <div className="reader-pane">
    <ReaderFind article={article} html={html} enhancement={enhancement} />
    <div className="canvas-reader" ref={onReader}>
      <article className="document-body" ref={setArticle} onClick={click} onKeyDown={keyDown} dangerouslySetInnerHTML={markup} />
      {article && <ReaderActions article={article} content={content} docId={docId} text={text} />}
      {charts.map(({ node, code }, i) => createPortal(<MermaidBlock code={code} />, node, String(i)))}
    </div>
    {lightbox && <ImageLightbox {...lightbox} close={() => setLightbox(null)} notify={store.getState().notify} />}
  </div>
})
