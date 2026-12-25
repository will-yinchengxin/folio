import { ChevronDown, ChevronUp, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

export function ReaderFind({ article, html }: { article: HTMLElement | null; html: string }) {
  const input = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const [hits, setHits] = useState<HTMLElement[]>([])
  useEffect(() => {
    function search(e: KeyboardEvent) {
      if (e.defaultPrevented || document.querySelector('[role=dialog]')) return
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        setOpen(true)
        input.current?.select()
      }
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', search)
    return () => window.removeEventListener('keydown', search)
  }, [])
  useEffect(() => {
    setIndex(0)
    const marks: HTMLElement[] = []
    if (open && query && article) {
      const nodes: Text[] = []
      const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT)
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!n.parentElement?.closest('svg,button,.katex-mathml,.mermaid-block,.reader-controls')) nodes.push(n as Text)
      }
      const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
      for (const node of nodes) {
        const matches = [...node.data.matchAll(pattern)]
        if (!matches.length) continue
        let start = 0
        const fragment = document.createDocumentFragment()
        for (const m of matches) {
          const mark = document.createElement('mark')
          mark.textContent = m[0]
          fragment.append(node.data.slice(start, m.index), mark)
          marks.push(mark)
          start = m.index + m[0].length
        }
        fragment.append(node.data.slice(start))
        node.replaceWith(fragment)
      }
    }
    setHits(marks)
    return () => {
      const parents = new Set(marks.map(m => m.parentNode))
      marks.forEach(m => m.replaceWith(m.textContent ?? ''))
      parents.forEach(p => p?.normalize())
    }
  }, [article, html, open, query])
  useEffect(() => {
    const current = hits[index]
    current?.classList.add('current-hit')
    current?.scrollIntoView?.({ block: 'center' })
    return () => current?.classList.remove('current-hit')
  }, [index, hits])
  const move = (step: number) => setIndex(i => hits.length ? (i + step + hits.length) % hits.length : 0)
  return open ? <div className="reader-find toolbar">
    <input autoFocus ref={input} aria-label="文内查找" value={query} onChange={e => setQuery(e.target.value)}
      onKeyDown={e => { if (e.key === 'Enter') move(e.shiftKey ? -1 : 1) }} />
    <span>{hits.length ? index + 1 : 0} / {hits.length}</span>
    <button className="icon-button" aria-label="上一处" data-tooltip="上一处" data-tooltip-shortcut="⇧↵" onClick={() => move(-1)}><ChevronUp /></button>
    <button className="icon-button" aria-label="下一处" data-tooltip="下一处" data-tooltip-shortcut="↵" onClick={() => move(1)}><ChevronDown /></button>
    <button className="icon-button" aria-label="关闭查找" data-tooltip="关闭查找" data-tooltip-shortcut="Esc" onClick={() => setOpen(false)}><X /></button>
  </div> : null
}
