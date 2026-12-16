import { attrs, button, clear, copyButton, el, formatBytes, formatRelativeTime, report, toast } from './dom.js'
import { icon } from './icons.js'

const indices = parsed => parsed.outline.map(s => s.index)

// Chapter keys include a duplicate counter. Project them by position after
// a known edit, so renames and removals cannot transfer stars to a namesake.
export function sectionPreferences(prefs, before, after, { order, edited, removed } = {}) {
  const keys = new Map()
  const delta = after.length - before.length
  if (order) {
    order.forEach((old, i) => keys.set(before[old].key, after[i].key))
  } else {
    const pivot = removed ?? edited ?? before.length
    for (const section of before) {
      if (section.index === removed || (section.index === edited && delta < 0)) continue
      const index = section.index > pivot ? section.index + delta : section.index
      if (after[index]) keys.set(section.key, after[index].key)
    }
  }
  const remap = entries => (entries || []).map(key => keys.get(key)).filter(Boolean)
  const result = { stars: remap(prefs.stars), recentSections: remap(prefs.recentSections) }
  if (order || prefs.originalOrder?.length) {
    const original = prefs.originalOrder?.length ? prefs.originalOrder : before.map(s => s.key)
    result.originalOrder = remap(original)
  }
  if (edited != null && after[edited] && delta >= 0) {
    const latest = after[edited].key
    result.recentSections = [latest, ...result.recentSections.filter(k => k !== latest)].slice(0, 50)
  }
  return result
}

// Markdown moves a complete sibling subtree. TXT chapters are independent.
function siblings(parsed, i) {
  if (parsed.kind !== 'markdown') return indices(parsed)
  const sections = parsed.outline
  const level = sections[i].level
  let first = i, end = i + 1
  while (first && sections[first - 1].level >= level) first--
  while (end < sections.length && sections[end].level >= level) end++
  return sections.slice(first, end).filter(s => s.level === level).map(s => s.index)
}

export function moveOrder(parsed, from, to) {
  const group = siblings(parsed, from)
  if (!group.includes(to) || from === to) return null
  const order = indices(parsed)
  const end = i => {
    let j = i + 1
    if (parsed.kind === 'markdown')
      while (j < order.length && parsed.outline[j].level > parsed.outline[i].level) j++
    return j
  }
  const stop = end(from)
  const target = to < from ? to : end(to) - (stop - from)
  const moved = order.splice(from, stop - from)
  order.splice(target, 0, ...moved)
  return order
}

function download(doc, text) {
  const href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }))
  const link = attrs(el('a'), { download: doc.name, href })
  link.click()
  setTimeout(() => URL.revokeObjectURL(href), 1000)
}

function drag(event, list, rows, parsed, from, reorder) {
  if (event.button !== 0 || !event.isPrimary) return
  if (event.pointerType !== 'mouse' && !event.target.closest('.icon-drag')) return
  const row = rows[from]
  const choices = siblings(parsed, from)
  const id = event.pointerId
  row.setPointerCapture(id)
  const events = new AbortController()
  const opts = { signal: events.signal }
  let y = event.clientY, frame, marker, to, moved = false
  function track() {
    if (!row.isConnected) return stop()
    const bounds = list.getBoundingClientRect()
    const distance = y < bounds.top + 32 ? -1 : y > bounds.bottom - 32 ? 1 : 0
    if (distance) list.scrollTop += distance * 8
    const targets = choices.filter(i => i !== from)
    const next = targets.find(i => {
      const box = rows[i].getBoundingClientRect()
      return y < box.top + box.height / 2
    })
    const position = next == null ? targets.length : targets.indexOf(next)
    to = choices[position]
    marker?.classList.remove('drop-before', 'drop-after')
    marker = rows[to]
    if (to !== from) {
      let last = to
      if (to > from && parsed.kind === 'markdown')
        while (parsed.outline[last + 1]?.level > parsed.outline[to].level) last++
      marker = rows[last]
      marker.classList.add(to < from ? 'drop-before' : 'drop-after')
    }
    frame = requestAnimationFrame(track)
  }
  function stop() {
    events.abort()
    cancelAnimationFrame(frame)
    marker?.classList.remove('drop-before', 'drop-after')
    row.classList.remove('dragging')
    if (row.hasPointerCapture(id)) row.releasePointerCapture(id)
  }
  row.addEventListener('pointermove', e => {
    if (e.pointerId !== id) return
    y = e.clientY
    if (!moved && Math.abs(y - event.clientY) > 3) {
      moved = true
      row.classList.add('dragging')
      track()
    }
  }, opts)
  row.addEventListener('pointerup', e => {
    if (e.pointerId !== id) return
    stop()
    if (moved) {
      const suppress = click => click.stopImmediatePropagation()
      row.addEventListener('click', suppress, { capture: true, once: true })
      setTimeout(() => row.removeEventListener('click', suppress, true), 0)
      if (from !== to) reorder(moveOrder(parsed, from, to), from).catch(report)
    }
  }, opts)
  row.addEventListener('lostpointercapture', stop, opts)
  row.addEventListener('pointercancel', stop, opts)
}

export function outlinePanel(ctx) {
  const root = document.getElementById('outline')
  const head = el('div', 'outline-head', icon('outline', 18), el('strong', '', '文档大纲'),
    button('panel', '收起大纲 ⌘\\', ctx.toggleRight))
  const list = el('nav', 'outline-list')
  const tools = el('div', 'outline-tools')
  const foot = el('footer', 'outline-foot')
  root.append(head, list, tools, foot)
  let rows = [], active = -1, frame, onlyStarred = false, previousId
  function activate(index) {
    if (index === active) return
    rows[active]?.removeAttribute('aria-current')
    active = index
    const row = rows[index]
    if (!row) return
    row.setAttribute('aria-current', 'location')
    const bounds = list.getBoundingClientRect(), rect = row.getBoundingClientRect()
    if (rect.top < bounds.top || rect.bottom > bounds.bottom) list.scrollTop += rect.top - bounds.top - bounds.height / 2
  }
  function spy() {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => {
      const { parsedDoc } = ctx.state()
      if (!parsedDoc?.outline.length) return
      const { scroller, source, anchors } = ctx.surface()
      if (!scroller) return
      let index = 0
      if (source) {
        for (const s of parsedDoc.outline) if (s.start <= source.selectionStart) index = s.index
      } else {
        const top = scroller.getBoundingClientRect().top + (scroller.id === 'stage' ? 96 : 45)
        let end = anchors.length
        while (index + 1 < end) {
          const mid = Math.floor((index + end) / 2)
          if (!anchors[mid] || anchors[mid].getBoundingClientRect().top > top) end = mid
          else index = mid
        }
        if (scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2)
          index = rows.length - 1
      }
      activate(index)
    })
  }
  function update(state) {
    const { activeDoc: doc, parsedDoc: parsed, workspace, editorText } = state
    clear(tools)
    clear(foot)
    clear(list)
    rows = []
    active = -1
    if (!doc) return
    const { outline, stats } = parsed
    const prefs = workspace.docPrefs[doc.docId] || {}
    const stars = prefs.stars || []
    const canMove = !doc.readOnly && parsed.capabilities.supportsReorder && outline.length > 1
    async function reorder(order, from) {
      const current = ctx.state()
      if (!order || !canMove || current.parsedDoc !== parsed || current.busy || current.loadingDoc) return
      if (current.dirty) return toast('请先保存或放弃草稿，再调整章节顺序')
      if (current.externalChanged) return ctx.diff()
      const result = ctx.registry.get(doc.kind).reorderSections(editorText, order)
      if (!result.ok) return toast(result.error)
      if (!await ctx.commit(result.text) || ctx.state().activeDocId !== doc.docId) return
      const after = ctx.state().parsedDoc.outline
      if (after.length !== order.length || ctx.state().dirty) return
      const docPrefs = sectionPreferences(prefs, outline, after, { order })
      await ctx.actions.updatePrefs({ docId: doc.docId, docPrefs })
      const target = order.indexOf(from)
      if (target >= 0 && ctx.state().parsedDoc.outline === after) {
        rows[target]?.focus({ preventScroll: true })
        ctx.jump(after[target], true)
      }
    }
    if (!outline.length) list.append(el('p', 'hint', '此文档暂无大纲'))
    if (previousId !== doc.docId || !outline.some(s => stars.includes(s.key))) onlyStarred = false
    previousId = doc.docId
    for (const s of outline) {
      const row = button(null, s.title || '未命名章节', () => ctx.jump(s), 'outline-row')
      attrs(row, { 'data-level': s.level })
      row.append(el('small', '', String(s.index + 1).padStart(2, '0')), el('span', 'truncate', s.title || '未命名章节'))
      if (stars.includes(s.key)) row.append(el('span', 'starred', icon('star', 13)))
      else if (onlyStarred) row.hidden = true
      if (canMove && !onlyStarred) {
        row.append(icon('drag', 17))
        row.title += ' · 拖动手柄或按 Option + ↑ / ↓ 排序'
        row.addEventListener('pointerdown', e => drag(e, list, rows, parsed, s.index, reorder))
        row.addEventListener('keydown', e => {
          if (!e.altKey || !['ArrowUp', 'ArrowDown'].includes(e.key)) return
          e.preventDefault()
          const group = siblings(parsed, s.index)
          const to = group[group.indexOf(s.index) + (e.key === 'ArrowDown' ? 1 : -1)]
          reorder(moveOrder(parsed, s.index, to), s.index).catch(report)
        })
      }
      rows.push(row)
      list.append(row)
    }
    if (stars.length) tools.append(button('star', '筛选收藏章节', () => {
      onlyStarred = !onlyStarred
      update(ctx.state())
    }, onlyStarred ? 'starred' : '', onlyStarred ? '显示全部' : '收藏章节'))
    if (canMove && prefs.originalOrder?.length && !onlyStarred) {
      const rank = new Map(prefs.originalOrder.map((key, i) => [key, i]))
      const position = i => rank.get(outline[i].key) ?? Infinity
      const order = indices(parsed).sort((a, b) => position(a) - position(b))
      if (order.some((i, index) => i !== index))
        tools.append(button('history', '恢复原序', () => reorder(order), '', '恢复原序'))
    }
    const details = el('dl', 'doc-stats')
    for (const [key, value] of [['字数', stats.words.toLocaleString('zh-CN')], ['行数', stats.lines],
      ['文件大小', formatBytes(doc.size)], ['最近修改', formatRelativeTime(doc.mtimeMs)]])
      details.append(el('dt', '', key), el('dd', '', value))
    foot.append(el('strong', '', '文档信息'), details,
      el('div', 'export', copyButton(editorText, '复制全文', true),
        button('download', '导出下载', () => download(doc, editorText), '', '导出下载')))
    spy()
  }
  return { update, spy, activate, activeIndex: () => active }
}
