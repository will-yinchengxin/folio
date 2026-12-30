import { ChevronDown, ChevronUp, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { registerReaderFind } from '../../utils/shortcuts'

export function ReaderFind({ article, html, enhancement }: { article: HTMLElement | null; html: string; enhancement: number }) {
  const input = useRef<HTMLInputElement>(null)
  const trigger = useRef<HTMLElement | null>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [term, setTerm] = useState('')
  const searched = useRef('')
  const scrollQuery = useRef<string | null>(null)
  const [index, setIndex] = useState(0)
  useEffect(() => {
    const timer = setTimeout(() => setTerm(query), 100)
    return () => clearTimeout(timer)
  }, [query])
  const [hits, setHits] = useState<HTMLElement[]>([])
  const close = () => {
    scrollQuery.current = null
    setOpen(false)
    if (trigger.current?.isConnected && !trigger.current.closest('[inert]')) trigger.current.focus()
  }
  useLayoutEffect(() => open ? registerReaderFind(close) : undefined, [open])
  useEffect(() => {
    function search(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || document.querySelector('[aria-modal="true"], .drawer-scrim')) return
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        if (!input.current) trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
        setOpen(true)
        input.current?.focus()
        input.current?.select()
      }
    }
    window.addEventListener('keydown', search)
    return () => window.removeEventListener('keydown', search)
  }, [])
  useLayoutEffect(() => {
    const newQuery = searched.current !== term
    if (open && article) searched.current = term
    const marks: HTMLElement[] = []
    if (open && term && article) {
      const nodes: Text[] = []
      const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT)
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!n.parentElement?.closest('svg,button,.katex-mathml,.mermaid-block,.reader-controls,.code-bar')) nodes.push(n as Text)
      }
      const pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
      for (const node of nodes) {
        const matches = [...node.data.matchAll(pattern)]
        if (!matches.length) continue
        let start = 0
        const fragment = document.createDocumentFragment()
        for (const m of matches) {
          const mark = document.createElement('mark')
          mark.className = 'find-hit'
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
    setIndex(previous => newQuery ? 0 : Math.min(previous, Math.max(0, marks.length - 1)))
    if (newQuery && scrollQuery.current === term && open && article) {
      scrollQuery.current = null
      marks[0]?.scrollIntoView?.({ block: 'center' })
    }
    return () => {
      const parents = new Set(marks.map(m => m.parentNode))
      marks.forEach(m => m.replaceWith(m.textContent ?? ''))
      parents.forEach(p => p?.normalize())
    }
  }, [article, html, enhancement, open, term])
  useLayoutEffect(() => {
    const current = hits[index]
    current?.classList.add('current-hit')
    return () => current?.classList.remove('current-hit')
  }, [index, hits])
  const move = (step: number) => {
    if (!hits.length) return
    const next = (index + step + hits.length) % hits.length
    setIndex(next)
    hits[next].scrollIntoView?.({ block: 'center' })
  }
  return open ? <div className="reader-find toolbar">
    <input autoFocus ref={input} aria-label="文内查找" value={query} onChange={e => {
      scrollQuery.current = e.target.value
      setQuery(e.target.value)
    }}
      onKeyDown={e => { if (e.key === 'Enter') move(e.shiftKey ? -1 : 1) }} />
    <span>{hits.length ? index + 1 : 0} / {hits.length}</span>
    <button className="icon-button" aria-label="上一处" data-tooltip="上一处" data-tooltip-shortcut="⇧↵" onClick={() => move(-1)}><ChevronUp /></button>
    <button className="icon-button" aria-label="下一处" data-tooltip="下一处" data-tooltip-shortcut="↵" onClick={() => move(1)}><ChevronDown /></button>
    <button className="icon-button" aria-label="关闭查找" data-tooltip="关闭查找" data-tooltip-shortcut="Esc" onClick={close}><X /></button>
  </div> : null
}
