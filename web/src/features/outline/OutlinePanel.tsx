import { GripVertical, RotateCcw, Star } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useWorkbench, useWorkbenchStore } from '../../store/workbenchStore'
import type { Tab } from '../../types/ui'
import type { Section } from './outlineParser'
import { keys, moveSection, restoreOrder, siblings } from './sectionReorder'

export function OutlinePanel({ tab, sections, current }: { tab: Tab; sections: Section[]; current: boolean }) {
  const store = useWorkbenchStore()
  const line = useWorkbench(state => state.visibleLine)
  const changing = useWorkbench(state => state.changingTree)
  const [starred, setStarred] = useState(false)
  const [drag, setDrag] = useState<number | null>(null)
  const [over, setOver] = useState<number | null>(null)
  const activeRef = useRef<HTMLButtonElement>(null)
  const active = sections.reduce((last, s, i) => s.line <= line ? i : last, -1)
  useEffect(() => { activeRef.current?.scrollIntoView?.({ block: 'nearest' }) }, [active])
  const { doc, docPrefs } = tab.document!
  const stars = keys(docPrefs.stars)
  const canMove = !doc.readOnly && doc.kind !== 'code' && !starred
  const locked = !current || changing || tab.saving || tab.externalChanged
  const { notify, edit, save, setDocPrefs, jumpTo } = store.getState()

  async function reorder(from?: number, to?: number) {
    if (!canMove || locked) return
    const result = from === undefined ? restoreOrder(tab.text, doc.kind, docPrefs) :
      moveSection(tab.text, doc.kind, from, to!, docPrefs)
    if (!result) return notify('无法安全重排，请选择同一父标题下的同级章节')
    edit(tab.id, result.text)
    await save(tab.id)
    const saved = store.getState().tabs.find(t => t.id === tab.id)
    if (!saved || saved.document?.doc.text !== result.text) return
    setDocPrefs(tab.id, result.prefs)
    if (from !== undefined && store.getState().activeDocId === tab.id) {
      const index = result.order.indexOf(from)
      jumpTo(tab.id, result.sections[index].line)
      requestAnimationFrame(() => activeRef.current?.focus({ preventScroll: true }))
    }
  }
  if (!sections.length) return <p className="panel-empty">此文档没有标题</p>
  return <>
    <div className="outline-tools toolbar">
      <button type="button" className="text-button" aria-pressed={starred} onClick={() => setStarred(!starred)}>
        <Star /> 仅收藏 · {stars.length}</button>
      {canMove && !!keys(docPrefs.originalOrder).length && <button type="button" disabled={locked} className="text-button"
        onClick={() => void reorder()}><RotateCcw /> 恢复原序</button>}
    </div>
    <ul className="outline-list">
      {sections.map((s, i) => {
        const marked = stars.includes(s.key)
        if (starred && !marked) return null
        return <li key={s.key} className={over === i ? 'drop-target' : undefined}
          onDragOver={e => {
            if (drag !== null && drag !== i && siblings(sections, doc.kind, drag).includes(i)) {
              e.preventDefault()
              setOver(i)
            }
          }} onDragLeave={() => setOver(null)}
          onDrop={e => {
            e.preventDefault()
            if (drag !== null) void reorder(drag, i)
            setOver(null)
            setDrag(null)
          }}>
          {canMove && <span className="drag-handle" title="拖动章节或按 ⌥↑ / ⌥↓" draggable={!locked}
            onDragStart={e => { e.dataTransfer.setData('application/x-folio-section', String(i)); setDrag(i) }}
            onDragEnd={() => { setDrag(null); setOver(null) }}><GripVertical /></span>}
          <button type="button" className="outline-link" ref={i === active ? activeRef : null}
            aria-current={i === active ? 'location' : undefined} title={s.text}
            style={{ paddingInlineStart: 4 + (s.level - 1) * 10 }}
            onClick={() => {
              jumpTo(tab.id, s.line)
              if (store.getState().compactPanel === 'inspector') store.getState().togglePanel('inspector')
            }} onKeyDown={e => {
              if (!canMove || !e.altKey || !['ArrowUp', 'ArrowDown'].includes(e.key)) return
              e.preventDefault()
              const group = siblings(sections, doc.kind, i)
              const to = group[group.indexOf(i) + (e.key === 'ArrowUp' ? -1 : 1)]
              if (to !== undefined) void reorder(i, to)
            }}><span className="truncate">{s.text}</span></button>
          <button type="button" className="icon-button" aria-label={'收藏章节 ' + s.text} aria-pressed={marked}
            disabled={tab.saving || !current} onClick={() => setDocPrefs(tab.id, { stars: marked ? stars.filter(k => k !== s.key) : [...stars, s.key] })}><Star /></button>
        </li>
      })}
    </ul>
    {starred && !sections.some(s => stars.includes(s.key)) && <p className="panel-empty">暂无收藏章节</p>}
  </>
}
