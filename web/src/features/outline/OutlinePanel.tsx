import { ArrowDown, ArrowUp, ChevronRight, GripVertical, RotateCcw, Star } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import { useWorkbench, useWorkbenchStore } from '../../store/workbenchStore'
import { isExternalDoc } from '../../types/api'
import type { Tab } from '../../types/ui'
import type { Section } from './outlineParser'
import { keys, moveSection, restoreOrder } from './sectionReorder'

interface Drag {
  id: number
  from: number
  x: number
  y: number
  source: string
  started: boolean
}
interface Insertion { row: number; below: boolean; to: number }

export function OutlinePanel({ tab, sections, current }: { tab: Pick<Tab, 'id' | 'document' | 'text' | 'saving' | 'externalChanged' | 'inline' | 'pendingOrder'>; sections: Section[]; current: boolean }) {
  const store = useWorkbenchStore()
  const line = useWorkbench(state => state.visibleLine)
  const changing = useWorkbench(state => state.changingTree)
  const [starred, setStarred] = useState(false)
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  const drag = useRef<Drag | null>(null)
  const [moving, setMoving] = useState<number | null>(null)
  const [over, setOver] = useState<Insertion | null>(null)
  const activeRef = useRef<HTMLButtonElement>(null)
  const { parents, hidden } = useMemo(() => {
    const parents = new Set<number>()
    const hidden = new Set<number>()
    sections.forEach((section, index) => {
      const parent = section.parent
      if (parent === null) return
      parents.add(parent)
      if (!starred && (hidden.has(parent) || collapsed.has(sections[parent].key))) hidden.add(index)
    })
    return { parents, hidden }
  }, [sections, starred, collapsed])
  let active = sections.reduce((last, s, i) => s.line <= line ? i : last, -1)
  while (hidden.has(active)) active = sections[active].parent ?? -1
  useEffect(() => { activeRef.current?.scrollIntoView?.({ block: 'nearest' }) }, [active])
  const { doc, docPrefs } = tab.document!
  const external = isExternalDoc(doc)
  const prefs = tab.pendingOrder ?? docPrefs
  const stars = keys(prefs.stars)
  const canMove = !external && !doc.readOnly && doc.kind !== 'code' && !starred && !tab.externalChanged
  const locked = !current || changing || tab.saving || !!tab.inline
  const { notify, commitText, setDocPrefs, jumpTo } = store.getState()
  const groups = useMemo(() => {
    const byParent = new Map<string, number[]>()
    return sections.map((s, i) => {
      const key = doc.kind === 'structured-txt' ? '' : s.parent + '/' + s.level
      const group = byParent.get(key) ?? []
      group.push(i)
      byParent.set(key, group)
      return { group, position: group.length - 1 }
    })
  }, [sections, doc.kind])

  async function reorder(from?: number, to?: number) {
    if (!canMove || locked) return
    const result = from === undefined ? restoreOrder(tab.text, doc.kind, prefs) :
      moveSection(tab.text, doc.kind, from, to!, prefs)
    if (!result) return notify('无法安全重排，请选择同一父标题下的同级章节')
    if (result.text === tab.text) return setDocPrefs(tab.id, result.prefs)
    const ok = await commitText(tab.id, tab.text, result.text, '已调整章节顺序并同步原文件', { order: result.prefs })
    if (ok && from !== undefined && store.getState().activeDocId === tab.id) {
      const index = result.order.indexOf(from)
      jumpTo(tab.id, result.sections[index].line)
      requestAnimationFrame(() => activeRef.current?.focus({ preventScroll: true }))
    }
  }

  function cancel() {
    drag.current = null
    setMoving(null)
    setOver(null)
  }
  useEffect(cancel, [tab.text, canMove, locked])
  function pointerDown(event: PointerEvent, from: number) {
    if (locked || !canMove || event.button !== 0 || drag.current) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { id: event.pointerId, from, source: tab.text, x: event.clientX, y: event.clientY, started: false }
  }
  function insertion(event: PointerEvent, source: Drag): Insertion | null {
    // Capture keeps events on the handle even when the pointer is over a different row.
    const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-outline-index]')
    if (!row || row.parentElement !== event.currentTarget.closest('ul')) return null
    const index = Number(row.dataset.outlineIndex)
    const { group, position } = groups[source.from]
    if (groups[index]?.group !== group || index === source.from) return null
    const rect = row.getBoundingClientRect()
    const below = event.clientY >= rect.top + rect.height / 2
    const slot = groups[index].position + Number(below)
    const to = group[slot - Number(slot > position)]
    return to === source.from ? null : { row: index, below, to }
  }
  function pointerMove(event: PointerEvent) {
    const source = drag.current
    if (!source || source.id !== event.pointerId || source.source !== tab.text) return
    if (!source.started && Math.hypot(event.clientX - source.x, event.clientY - source.y) <= 4) return
    source.started = true
    setMoving(source.from)
    setOver(insertion(event, source))
  }
  function pointerUp(event: PointerEvent) {
    const source = drag.current
    if (!source || source.id !== event.pointerId) return
    const destination = source.started && source.source === tab.text && insertion(event, source)
    cancel()
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
    if (destination) void reorder(source.from, destination.to)
  }

  if (!sections.length) return <p className="panel-empty">此文档没有标题</p>
  return <>
    {(!external || parents.size > 0) && <div className="outline-tools toolbar">
      {!external && <button type="button" className="text-button" aria-pressed={starred} onClick={() => setStarred(!starred)}>
        <Star /> 仅收藏 · {stars.length}</button>}
      {!starred && parents.size > 0 && <>
        <button type="button" className="text-button" disabled={[...parents].every(i => collapsed.has(sections[i].key))}
          onClick={() => setCollapsed(new Set([...parents].map(i => sections[i].key)))}>全部折叠</button>
        <button type="button" className="text-button" disabled={![...parents].some(i => collapsed.has(sections[i].key))}
          onClick={() => setCollapsed(new Set())}>全部展开</button>
      </>}
      {canMove && !!keys(prefs.originalOrder).length && <button type="button" disabled={locked} className="text-button"
        onClick={() => void reorder()}><RotateCcw /> 恢复原序</button>}
    </div>}
    <ul className="outline-list">
      {sections.map((s, i) => {
        const marked = stars.includes(s.key)
        if ((starred && !marked) || hidden.has(i)) return null
        const { group, position } = groups[i]
        const movable = canMove && group.length > 1
        const up = group[position - 1], down = group[position + 1]
        return <li key={s.key} data-outline-index={i} className={moving === i ? 'drag-source' :
          over?.row === i ? over.below ? 'insert-below' : 'insert-above' : undefined}
          onKeyDown={e => {
            if (!movable || locked || !e.altKey || !['ArrowUp', 'ArrowDown'].includes(e.key)) return
            e.preventDefault()
            const to = e.key === 'ArrowUp' ? up : down
            if (to !== undefined) void reorder(i, to)
          }}>
          {movable && <span className="drag-handle" aria-disabled={locked} data-tooltip="拖动排序" data-tooltip-shortcut="⌥↑ / ⌥↓"
            onPointerDown={e => pointerDown(e, i)} onPointerMove={pointerMove} onPointerUp={pointerUp}
            onPointerCancel={cancel} onLostPointerCapture={cancel}><GripVertical /></span>}
          {!starred && parents.has(i) && <button type="button" className="icon-button outline-toggle"
            data-tooltip={collapsed.has(s.key) ? '展开大纲' : '折叠大纲'}
            aria-label={(collapsed.has(s.key) ? '展开 ' : '折叠 ') + s.text} aria-expanded={!collapsed.has(s.key)}
            onClick={() => setCollapsed(previous => {
              const next = new Set(previous)
              if (next.has(s.key)) next.delete(s.key)
              else next.add(s.key)
              return next
            })}><ChevronRight /></button>}
          <button type="button" className="outline-link" ref={i === active ? activeRef : null}
            aria-current={i === active ? 'location' : undefined} title={s.text}
            style={{ paddingInlineStart: 4 + (s.level - 1) * 10 }}
            onClick={() => {
              jumpTo(tab.id, s.line)
              if (store.getState().compactPanel === 'inspector') store.getState().togglePanel('inspector')
            }}><span className="truncate">{s.text}</span></button>
          {movable && <span className="outline-step">
            <button type="button" className="icon-button" data-tooltip="上移" data-tooltip-shortcut="⌥↑" aria-label={'上移 ' + s.text} disabled={locked || up === undefined}
              onClick={() => void reorder(i, up)}><ArrowUp /></button>
            <button type="button" className="icon-button" data-tooltip="下移" data-tooltip-shortcut="⌥↓" aria-label={'下移 ' + s.text} disabled={locked || down === undefined}
              onClick={() => void reorder(i, down)}><ArrowDown /></button>
          </span>}
          {!external && <button type="button" className="icon-button" data-tooltip={marked ? '取消收藏章节' : '收藏章节'}
            aria-label={'收藏章节 ' + s.text} aria-pressed={marked}
            disabled={tab.saving || !current || !!tab.pendingOrder} onClick={() => setDocPrefs(tab.id, { stars: marked ? stars.filter(k => k !== s.key) : [...stars, s.key] })}><Star /></button>}
        </li>
      })}
    </ul>
    {starred && !sections.some(s => stars.includes(s.key)) && <p className="panel-empty">暂无收藏章节</p>}
  </>
}
