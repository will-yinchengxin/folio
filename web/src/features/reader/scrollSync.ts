import type { EditorState } from '@codemirror/state'

export interface ScrollEditor {
  scrollDOM: HTMLElement
  dom?: HTMLElement
  contentDOM?: HTMLElement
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

export function previewAnchors(reader: HTMLElement, totalLines?: number) {
  const origin = reader.getBoundingClientRect().top - reader.scrollTop
  const points: Anchor[] = []
  for (const el of reader.querySelectorAll<HTMLElement>('[data-source-line]')) {
    const line = Number(el.dataset.sourceLine)
    const top = el.getBoundingClientRect().top - origin
    if (line > (points.at(-1)?.line ?? 0) && top > (points.at(-1)?.top ?? -1)) points.push({ line, top })
  }
  return totalLines ? withTail(points, totalLines, reader.scrollHeight - reader.clientHeight) : points
}

// Keep real block boundaries, extending only the unmarked tail of a long paragraph.
function withTail(points: Anchor[], end: number, height: number) {
  const last = points.at(-1) ?? { line: 1, top: 0 }
  if (last.line >= end || last.top >= height) return points
  return [...(points.length ? points : [last]), { line: end, top: height }]
}

function editorLine(view: ScrollEditor, top: number) {
  const y = Math.max(0, top - view.documentPadding.top)
  const { doc } = view.state
  const { from } = view.lineBlockAtHeight(y)
  let line = doc.lineAt(from).number
  let block = view.lineBlockAt(from)
  // In an unrendered wrapped region CodeMirror guesses the line by character
  // offset. Invert the same line positions used for writes if that guess missed.
  if (y < block.top || y > block.top + block.height) {
    let lo = y < block.top ? 1 : line
    let hi = y < block.top ? line : doc.lines + 1
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1
      if (view.lineBlockAt(doc.line(mid).from).top <= y) lo = mid
      else hi = mid
    }
    line = lo
    block = view.lineBlockAt(doc.line(line).from)
  }
  return Math.min(doc.lines, line + Math.max(0, y - block.top) / Math.max(1, block.height))
}
function editorTop(view: ScrollEditor, line: number) {
  const n = Math.max(1, Math.min(Math.floor(line), view.state.doc.lines))
  const block = view.lineBlockAt(view.state.doc.line(n).from)
  return block.top + (line - n) * block.height + view.documentPadding.top
}

export function readerLine(reader: HTMLElement, totalLines?: number): number {
  return Math.floor(readerPosition(previewAnchors(reader, totalLines), reader.scrollTop))
}

function readerPosition(points: Anchor[], top: number) {
  const line = interpolate(points, top, 'top')
  const next = Math.ceil(line)
  // Match the one-pixel write tolerance even at small local line heights.
  if (next > line && next - line < 0.5 && interpolate(points, top + 1, 'top') >= next) return next
  return line
}

export function editorVisibleLine(view: ScrollEditor): number {
  const line = editorLine(view, view.scrollDOM.scrollTop)
  const next = Math.ceil(line)
  if (next <= view.state.doc.lines && next > line && next - line < 0.5 &&
      editorTop(view, next) - view.scrollDOM.scrollTop <= 1) return next
  return Math.min(view.state.doc.lines, Math.floor(line))
}

type Side = 'editor' | 'reader'
export type EditorActivity = 'edit' | 'layout'

interface PreviewVersion {
  preview: object | null
  isCurrent(): boolean
}

interface ScrollSyncOptions extends Partial<PreviewVersion> {
  // Null preserves the event-driven behavior of connectScroll.
  initialDriver?: Side | null
  initialReaderLine?: number
  initialJump?: number
  totalLines?(): number
  onDriverChange?(side: Side): void
}

export interface ScrollSyncController {
  sampleLine(): number
  align(side: Side): void
  updatePreview(preview: object | null): void
  notifyEditorActivity(kind: EditorActivity): void
  notifyJump(line: number): void
  dispose(): void
}

const directionLock = 120
const echoWindow = 220
const searchWindow = 260
const layoutWindow = 250
const intentEvents = ['wheel', 'pointerdown', 'touchstart', 'touchmove', 'keydown', 'click', 'input', 'change'] as const
const scrollKeys = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '])

function hitsScrollbar(event: Event, scroller: HTMLElement) {
  const target = event.target
  if (event.type !== 'pointerdown' || !(target instanceof Element) || !scroller.contains(target) ||
      scroller.scrollHeight <= scroller.clientHeight || target.closest('button, input, select, textarea, a, [role="button"]')) return false
  const rect = scroller.getBoundingClientRect()
  const x = (event as PointerEvent).clientX - rect.left
  const width = rect.width || scroller.offsetWidth
  if (width <= 0 || x < 0 || x > width) return false
  // Overlay scrollbars occupy the trailing edge without reducing clientWidth.
  const gutter = scroller.offsetWidth - scroller.clientWidth
  return gutter > 0 ? x >= scroller.clientLeft + scroller.clientWidth || x < scroller.clientLeft : x >= width - 16
}

function readerScrollIntent(event: Event, reader: HTMLElement) {
  const target = event.target
  if (!(target instanceof Element)) return false
  // ReaderFind is a sibling of the scroller. Its debounced search can scroll to a hit.
  if (!reader.contains(target)) return !!target.closest('input, .reader-find button')
  if (event.type === 'wheel' || event.type === 'touchmove' || event.type === 'touchstart') return true
  return event.type === 'keydown' && scrollKeys.has((event as KeyboardEvent).key)
}

function scrollMap(points: Anchor[], end: number, height: number) {
  return [{ line: 1, top: 0 },
    ...points.filter(p => p.line > 1 && p.line < end && p.top > 0 && p.top < height),
    { line: end, top: height }]
}

function mappedEditorTop(view: ScrollEditor, reader: HTMLElement, points: Anchor[], maxEditor: number, handoff: boolean) {
  if (reader.scrollTop <= 0) return 0
  if (!handoff && reader.scrollTop >= reader.scrollHeight - reader.clientHeight) return maxEditor
  return editorTop(view, readerPosition(points, reader.scrollTop))
}

function observeLayout(view: ScrollEditor | null, reader: HTMLElement | null,
  onReaderLayout: (fold: boolean) => void, onEditorResize: () => void) {
  let active = true
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(entries => {
    if (!active) return
    if (entries?.length && entries.every(entry => entry.target === view?.contentDOM)) {
      onEditorResize()
    } else onReaderLayout(false)
  }) : null
  if (reader) resize?.observe(reader)
  if (view?.contentDOM) resize?.observe(view.contentDOM)
  let article: Element | undefined
  const observeArticle = () => {
    const next = reader?.firstElementChild ?? undefined
    if (next === article) return
    if (article) resize?.unobserve(article)
    article = next
    if (article) resize?.observe(article)
  }
  observeArticle()
  const mutations = reader && new MutationObserver(records => {
    if (!active) return
    observeArticle()
    onReaderLayout(records.some(record => record.attributeName === 'data-collapsed'))
  })
  if (reader) mutations?.observe(reader, { childList: true, subtree: true, attributes: true,
    attributeFilter: ['data-collapsed', 'data-source-line'] })
  return () => {
    active = false
    mutations?.disconnect()
    resize?.disconnect()
  }
}

export function createScrollSync(view: ScrollEditor | null, reader: HTMLElement | null, report: (line: number) => void,
  options: ScrollSyncOptions = {}): ScrollSyncController {
  const source = view?.scrollDOM
  const split = !!(source && reader)
  const legacy = options.initialDriver === null
  const isCurrent = () => options.isCurrent?.() ?? true
  let disposed = false
  let driver: Side = options.initialDriver ?? (source ? 'editor' : 'reader')
  let lockedUntil = 0
  let readerLayoutUntil = 0
  let jumpUntil = 0
  let jumpLine = options.initialJump
  let frame: number | undefined
  let retry: number | undefined
  let draggingScrollbar: Side | undefined
  let initialReaderLine = options.initialReaderLine
  let readerHandoff = false
  let readerTop = reader?.scrollTop
  let pendingSync: Side | undefined
  let points: Anchor[] | undefined
  let cache: { end: number; height: number; map: Anchor[]; handoff: Anchor[] } | undefined
  let intent: { side: Side; until: number; top: number; kind?: 'scroll' | 'search' | 'touchstart' } | undefined
  const echo: Partial<Record<Side, { top: number; until: number }>> = {}

  const invalidate = () => { points = undefined; cache = undefined }
  const resetIntent = (side: Side, top: number, preserveSearch = false) => {
    if (intent?.side !== side) return
    // A held scrollbar survives a layout commit. Rebase its displacement
    // so the commit or a programmatic write cannot count as a drag.
    if (draggingScrollbar === side || (preserveSearch && intent.kind === 'search')) intent.top = top
    else intent = undefined
  }
  const protectReader = (preserveSearch = false) => {
    if (!split || !reader) return
    readerLayoutUntil = Date.now() + layoutWindow
    if (intent?.side === 'reader' && !(preserveSearch && intent.kind === 'search')) resetIntent('reader', reader.scrollTop)
  }
  const setDriver = (side: Side) => {
    driver = side
    readerHandoff = false
    options.onDriverChange?.(side)
  }
  const cancelSync = () => {
    if (frame !== undefined) cancelAnimationFrame(frame)
    if (retry !== undefined) clearTimeout(retry)
    frame = retry = undefined
  }
  const clearJump = () => {
    if (retry !== undefined) clearTimeout(retry)
    retry = undefined
    jumpUntil = 0
    jumpLine = undefined
  }
  const hasMoved = (side: Side, top: number, tolerance: number) => {
    if (intent?.side !== side || Math.abs(top - intent.top) <= tolerance) return false
    if (draggingScrollbar === side) return true
    const now = Date.now()
    if (now >= intent.until) return false
    // A pending search alone cannot authorize a preview reset to the top.
    if (top === 0 && now < readerLayoutUntil && intent.kind === 'search') return !!reader?.querySelector('mark.current-hit')
    return true
  }
  // A mode change or a queued layout frame can precede the native scroll event.
  const liveMotion = () => {
    if (!intent) return
    const target = intent.side === 'editor' ? source : reader
    if (target && hasMoved(intent.side, target.scrollTop, 1)) return { side: intent.side, top: target.scrollTop }
  }
  const acceptScroll = (side: Side, top: number, active: boolean, stale: boolean) => {
    lockedUntil = Date.now() + directionLock
    if (active) intent = { side, until: lockedUntil, top }
    delete echo[side]
    clearJump()
    setDriver(side)
    pendingSync = stale ? side : undefined
    if (side === 'reader') {
      readerLayoutUntil = 0
      readerTop = top
    }
  }

  // Cache DOM measurements separately from the endpoints, which can change
  // whenever CodeMirror measures more of the document.
  const mapping = () => {
    if (!reader) return []
    points ??= previewAnchors(reader)
    const height = reader.scrollHeight - reader.clientHeight
    const maxEditor = source ? source.scrollHeight - source.clientHeight : 0
    const end = view && maxEditor > 0 ? editorLine(view, maxEditor) : view?.state.doc.lines ?? options.totalLines?.() ?? 1
    if (!cache || cache.end !== end || cache.height !== height) {
      const map = split ? scrollMap(points, end, height) : points
      // Sparse paragraphs need the same start and end in both directions.
      // Preserve real anchors beyond the editor's last scrollable line on entry.
      const handoff = split && (points.at(-1)?.line ?? 1) < end ? map : withTail(points, end, height)
      cache = { end, height, map, handoff }
    }
    return !split || readerHandoff ? cache.handoff : cache.map
  }
  const boundLine = (line: number) => Math.max(1, Math.min(view?.state.doc.lines ?? line, line))
  const visibleLine = (side: Side, map?: Anchor[]) => {
    if (side === 'editor' && view) return editorVisibleLine(view)
    return reader ? boundLine(Math.floor(readerPosition(map ?? mapping(), reader.scrollTop))) : 1
  }
  const sampleLine = () => disposed ? 1 : visibleLine(liveMotion()?.side ?? pendingSync ?? driver)

  const write = (side: Side, target: HTMLElement, top: number) => {
    const next = Math.max(0, Math.min(target.scrollHeight - target.clientHeight, top))
    if (Math.abs(target.scrollTop - next) <= 1) return
    resetIntent(side, next, true)
    echo[side] = { top: next, until: Date.now() + echoWindow }
    target.scrollTop = next
  }
  const sync = () => {
    frame = undefined
    if (disposed) return
    const stale = split && !isCurrent()
    const motion = liveMotion()
    if (motion) acceptScroll(motion.side, motion.top, true, stale)
    if (stale) {
      pendingSync = driver
      if (driver === 'editor' && view) report(editorVisibleLine(view))
      return
    }
    // Restore the last confirmed reader motion if replacing the preview clamped
    // its pixels. With no pending gesture the editor protects against a clamp.
    if (split && reader && Date.now() < readerLayoutUntil && reader.scrollTop !== readerTop) {
      if (pendingSync === 'reader' && readerTop !== undefined) write('reader', reader, readerTop)
      else setDriver('editor')
    }
    pendingSync = undefined
    const map = mapping()
    if (reader && readerHandoff && initialReaderLine !== undefined && reader.scrollTop === readerTop) {
      // Reader controls can add height after the initial React layout effect.
      // A mounted editor also supplies the final endpoint for a sparse tail.
      write('reader', reader, interpolate(map, initialReaderLine, 'line'))
    }
    initialReaderLine = undefined
    if (jumpLine === undefined) report(visibleLine(driver, map))
    if (!view || !source || !reader) return
    const maxEditor = source.scrollHeight - source.clientHeight
    const maxReader = reader.scrollHeight - reader.clientHeight
    if (maxEditor <= 0 || maxReader <= 0) return
    const end = map.at(-1)?.line ?? 1
    if (driver === 'editor') {
      const top = end <= 1 ? source.scrollTop / maxEditor * maxReader
        : interpolate(map, editorLine(view, source.scrollTop), 'line')
      write('reader', reader, top)
    } else {
      const top = end <= 1 ? reader.scrollTop / maxReader * maxEditor
        : mappedEditorTop(view, reader, map, maxEditor, readerHandoff)
      write('editor', source, top)
    }
    readerTop = reader.scrollTop
  }
  const schedule = () => {
    if (disposed || retry !== undefined || frame !== undefined) return
    const delay = jumpUntil - Date.now()
    if (delay > 0) {
      retry = window.setTimeout(() => {
        retry = undefined
        schedule()
      }, delay)
    } else frame = requestAnimationFrame(sync)
  }
  const align = (side: Side) => {
    if (disposed) return
    setDriver(side)
    readerHandoff = side === 'reader'
    if (side === 'editor') protectReader()
    else readerTop = reader?.scrollTop
    schedule()
  }

  const onScroll = (side: Side, target: HTMLElement) => {
    if (disposed) return
    const now = Date.now()
    const top = target.scrollTop
    const expected = echo[side]
    const active = hasMoved(side, top, 0)
    if (!active && side === 'reader' && initialReaderLine !== undefined && top === readerTop) return
    if (!active && expected && now < expected.until && Math.abs(top - expected.top) <= 2) return
    if (!active && now < jumpUntil) return
    const stale = split && !isCurrent()
    if (stale && side === 'reader' && !active) return
    if (split && !active) {
      if (legacy && side !== driver && now < lockedUntil) return
      if ((!legacy && side !== driver) || (side === 'reader' && now < readerLayoutUntil)) {
        if (side === 'reader' && readerTop !== top && pendingSync !== 'reader') setDriver('editor')
        schedule()
        return
      }
    }
    acceptScroll(side, top, active, stale)
    schedule()
  }

  const scheduleSplit = () => {
    if (split && isCurrent()) schedule()
  }
  const layoutChanged = (fold: boolean) => {
    invalidate()
    // Folding can clamp even a reader-driven viewport. Keep the editor fixed
    // until the new reader anchors have been measured.
    if (fold && split) {
      pendingSync = undefined
      setDriver('editor')
    }
    if (driver === 'editor') protectReader(!fold)
    scheduleSplit()
  }
  const endDrag = () => {
    const motion = !disposed && liveMotion()
    if (motion && motion.side === draggingScrollbar) {
      acceptScroll(motion.side, motion.top, true, split && !isCurrent())
      schedule()
    }
    if (intent?.side === draggingScrollbar) intent = undefined
    draggingScrollbar = undefined
    window.removeEventListener('pointerup', endDrag, true)
    window.removeEventListener('pointercancel', endDrag, true)
  }
  const listen = (side: Side, scroller: HTMLElement, input: Element) => {
    const scroll = () => onScroll(side, scroller)
    const rememberIntent = (event: Event) => {
      if (event instanceof KeyboardEvent && (event.metaKey || event.ctrlKey || event.altKey)) return
      if (hitsScrollbar(event, scroller)) {
        draggingScrollbar = side
        window.addEventListener('pointerup', endDrag, true)
        window.addEventListener('pointercancel', endDrag, true)
      } else if (side === 'reader') {
        if (event.target instanceof Element && event.target.closest('button.code-fold') && event.type !== 'wheel') {
          if (event.type === 'click') layoutChanged(true)
          return
        }
        if (!readerScrollIntent(event, scroller)) return
      } else if (event.type === 'click' || event.type === 'input' || event.type === 'change') return
      // Only a subsequent effective scroll confirms a change of driver.
      const search = side === 'reader' && event.target instanceof Element && !scroller.contains(event.target)
      const now = Date.now()
      // Repeated wheel events may all precede the same native scroll event.
      const top = intent?.side === side && now < intent.until ? intent.top : scroller.scrollTop
      const kind = search ? 'search' : event.type === 'touchstart' ? 'touchstart' : 'scroll'
      intent = { side, until: now + (search ? searchWindow : echoWindow), top, kind }
    }
    scroller.addEventListener('scroll', scroll, { passive: true })
    for (const event of intentEvents) input.addEventListener(event, rememberIntent, { capture: true, passive: true })
    return () => {
      scroller.removeEventListener('scroll', scroll)
      for (const event of intentEvents) input.removeEventListener(event, rememberIntent, true)
    }
  }
  const removeEditor = source && listen('editor', source, view?.dom ?? source)
  const removeReader = reader && listen('reader', reader, reader.closest('.reader-pane') ?? reader)

  const stopObserving = observeLayout(view, reader, layoutChanged, scheduleSplit)
  const notifyJump = (line: number) => {
    if (disposed) return
    cancelSync()
    intent = undefined
    pendingSync = undefined
    initialReaderLine = readerHandoff ? line : undefined
    readerTop = reader?.scrollTop
    jumpLine = line
    jumpUntil = Date.now() + layoutWindow
    protectReader()
    report(boundLine(line))
  }
  if (options.initialJump !== undefined) notifyJump(options.initialJump)
  else if (!legacy && (view || reader)) align(driver)
  return {
    sampleLine,
    align,
    updatePreview() {
      if (disposed) return
      invalidate()
      // A preview commit can precede scroll delivery. Capture the displacement
      // before layout protection rebases the drag or clears the gesture.
      const motion = liveMotion()
      if (motion?.side === 'reader' && (intent?.kind === 'scroll' || draggingScrollbar === 'reader' ||
          (intent?.kind === 'search' && motion.top > 0))) {
        acceptScroll('reader', motion.top, true, true)
      }
      protectReader(true)
      if (!isCurrent()) return
      if (pendingSync) setDriver(pendingSync)
      schedule()
    },
    notifyEditorActivity(kind) {
      if (disposed) return
      if (kind === 'edit') {
        setDriver('editor')
        clearJump()
        pendingSync = split && !isCurrent() ? 'editor' : undefined
      }
      protectReader()
      schedule()
    },
    notifyJump,
    dispose() {
      if (disposed) return
      disposed = true
      cancelSync()
      endDrag()
      stopObserving()
      removeEditor?.()
      removeReader?.()
    },
  }
}

export function connectScroll(view: ScrollEditor | null, reader: HTMLElement | null, report: (line: number) => void,
  version?: PreviewVersion): () => void {
  return createScrollSync(view, reader, report, { ...version, initialDriver: null }).dispose
}
