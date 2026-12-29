import type { EditorState } from '@codemirror/state'

interface ScrollEditor {
  scrollDOM: HTMLElement
  state: EditorState
  documentPadding: { top: number }
  lineBlockAtHeight(y: number): { from: number; top: number; height: number }
  lineBlockAt(pos: number): { top: number; height: number }
}

export interface Anchor { line: number; top: number }
export function interpolate(anchors: Anchor[], value: number, axis: keyof Anchor) {
  const result = axis === 'line' ? 'top' : 'line'
  if (!anchors.length) return result === 'line' ? 1 : 0
  let lo = 0, hi = anchors.length - 1
  if (value <= anchors[lo][axis]) return anchors[lo][result]
  if (value >= anchors[hi][axis]) return anchors[hi][result]
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (anchors[mid][axis] <= value) lo = mid
    else hi = mid
  }
  const a = anchors[lo], b = anchors[hi]
  return a[result] + (b[result] - a[result]) * (value - a[axis]) / (b[axis] - a[axis] || 1)
}

export function previewAnchors(reader: HTMLElement) {
  const origin = reader.getBoundingClientRect().top - reader.scrollTop
  const points: Anchor[] = []
  for (const el of reader.querySelectorAll<HTMLElement>('[data-source-line]')) {
    const line = Number(el.dataset.sourceLine)
    const top = el.getBoundingClientRect().top - origin
    if (line > (points.at(-1)?.line ?? 0) && top > (points.at(-1)?.top ?? -1)) points.push({ line, top })
  }
  return points
}

function editorLine(view: ScrollEditor, top: number) {
  const y = Math.max(0, top - view.documentPadding.top)
  const block = view.lineBlockAtHeight(y)
  return view.state.doc.lineAt(block.from).number + Math.max(0, y - block.top) / Math.max(1, block.height)
}
function editorTop(view: ScrollEditor, line: number) {
  const n = Math.max(1, Math.min(Math.floor(line), view.state.doc.lines))
  const block = view.lineBlockAt(view.state.doc.line(n).from)
  return block.top + (line - n) * block.height + view.documentPadding.top
}

export function connectScroll(view: ScrollEditor | null, reader: HTMLElement | null, report: (line: number) => void,
  version?: { preview: object | null; isCurrent(): boolean }) {
  const source = view?.scrollDOM
  let points: Anchor[] | undefined
  let owner: EventTarget | null = null
  let release = 0, frame = 0
  let cache: { doc: EditorState['doc']; preview: object | null | undefined; end: number; height: number; map: Anchor[] } | undefined
  const invalidate = () => { points = undefined; cache = undefined }
  const changes = new MutationObserver(invalidate)
  if (reader) changes.observe(reader, { childList: true, subtree: true })
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(invalidate) : null
  if (reader?.firstElementChild) observer?.observe(reader.firstElementChild)
  const sync = (origin: EventTarget) => {
    const fromEditor = origin === source && view
    if (view && reader && version && !version.isCurrent()) {
      if (fromEditor) report(Math.floor(editorLine(view, source!.scrollTop) + 0.05))
      return
    }
    if (reader && !points) points = previewAnchors(reader)
    const line = fromEditor ? editorLine(view, source!.scrollTop) : interpolate(points ?? [], reader!.scrollTop, 'top')
    report(Math.floor(line + 0.05))
    if (!view || !reader || !source || !points) return
    const maxEditor = source.scrollHeight - source.clientHeight
    const maxReader = reader.scrollHeight - reader.clientHeight
    if (maxEditor <= 0 || maxReader <= 0) return
    const end = editorLine(view, maxEditor)
    if (!cache || cache.doc !== view.state.doc || cache.preview !== version?.preview ||
        cache.end !== end || cache.height !== maxReader) {
      cache = { doc: view.state.doc, preview: version?.preview, end, height: maxReader, map: [{ line: 1, top: 0 },
        ...points.filter(p => p.line > 1 && p.line < end && p.top > 0 && p.top < maxReader),
        { line: end, top: maxReader }] }
    }
    const { map } = cache
    const target = fromEditor ? reader : source
    const top = fromEditor ? interpolate(map, line, 'line') :
      reader.scrollTop === 0 ? 0 : editorTop(view, interpolate(map, reader.scrollTop, 'top'))
    if (Math.abs(target.scrollTop - top) > 1) target.scrollTop = top
  }
  const scroll = (event: Event) => {
    const target = event.currentTarget!
    if (owner && owner !== target) return
    owner = target
    clearTimeout(release)
    release = window.setTimeout(() => { owner = null }, 120)
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => sync(target))
  }
  const takeOver = (event: Event) => { if (event.currentTarget !== owner) owner = null }
  const panes = [source, reader]
  for (const pane of panes) {
    pane?.addEventListener('scroll', scroll, { passive: true })
    pane?.addEventListener('wheel', takeOver, { passive: true })
    pane?.addEventListener('pointerdown', takeOver)
  }
  return () => {
    clearTimeout(release)
    cancelAnimationFrame(frame)
    observer?.disconnect()
    changes.disconnect()
    for (const pane of panes) {
      pane?.removeEventListener('scroll', scroll)
      pane?.removeEventListener('wheel', takeOver)
      pane?.removeEventListener('pointerdown', takeOver)
    }
  }
}
