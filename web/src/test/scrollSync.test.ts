import { EditorState } from '@codemirror/state'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { connectScroll, createScrollSync, editorVisibleLine, readerLine } from '../features/reader/scrollSync'

it('maps both panes with real source lines, holds the source for 120ms and detaches', () => {
  vi.useFakeTimers()
  const source = document.createElement('div')
  const reader = document.createElement('div')
  for (const element of [source, reader]) {
    Object.defineProperties(element, { clientHeight: { value: 100 }, scrollHeight: { value: 1100 } })
  }
  for (const [line, y] of [[1, 0], [11, 300], [31, 600]]) {
    const node = document.createElement('p')
    node.dataset.sourceLine = String(line)
    node.getBoundingClientRect = () => new DOMRect(0, y - reader.scrollTop, 100, 10)
    reader.append(node)
  }
  const state = EditorState.create({ doc: 'x\n'.repeat(100) })
  const view = {
    scrollDOM: source, documentPadding: { top: 0 }, state,
    lineBlockAtHeight(y: number) { return { from: Math.floor(y / 20) * 2, top: Math.floor(y / 20) * 20, height: 20 } },
    lineBlockAt(pos: number) { return { top: pos * 10, height: 20 } },
  }
  const report = vi.fn()
  const release = connectScroll(view, reader, report)
  const scroll = (element: HTMLElement, top: number) => {
    element.scrollTop = top
    element.dispatchEvent(new Event('scroll'))
    vi.advanceTimersByTime(20)
  }
  try {
    scroll(source, 100)
    expect(reader.scrollTop).toBe(150)
    expect(report).toHaveBeenLastCalledWith(6)
    scroll(reader, 450)
    expect(source.scrollTop).toBe(100)
    expect(report).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(80)
    scroll(reader, 450)
    expect(source.scrollTop).toBe(400)
    expect(report).toHaveBeenLastCalledWith(21)
    source.dispatchEvent(new Event('wheel'))
    scroll(source, 1000)
    expect(reader.scrollTop).toBe(1000)
    release()
    scroll(source, 0)
    expect(reader.scrollTop).toBe(1000)
  } finally {
    release()
    vi.useRealTimers()
  }
})

it('ignores stale preview versions and avoids scrollTop writes within one pixel', () => {
  vi.useFakeTimers()
  const source = document.createElement('div')
  const reader = document.createElement('div')
  const node = document.createElement('p')
  node.dataset.sourceLine = '11'
  reader.append(node)
  node.getBoundingClientRect = () => new DOMRect(0, 200 - reader.scrollTop, 100, 10)
  let top = 101
  const writeTop = vi.fn((value: number) => { top = value })
  Object.defineProperty(reader, 'scrollTop', { get: () => top, set: writeTop })
  for (const element of [source, reader]) {
    Object.defineProperties(element, { clientHeight: { value: 100 }, scrollHeight: { value: 1100 } })
  }
  const view = {
    scrollDOM: source, documentPadding: { top: 0 }, state: EditorState.create({ doc: 'x\n'.repeat(100) }),
    lineBlockAtHeight(y: number) { return { from: Math.floor(y / 20) * 2, top: Math.floor(y / 20) * 20, height: 20 } },
    lineBlockAt(pos: number) { return { top: pos * 10, height: 20 } },
  }
  let current = false
  const stop = connectScroll(view, reader, vi.fn(), { preview: {}, isCurrent: () => current })
  const scroll = (value: number) => {
    source.scrollTop = value
    source.dispatchEvent(new Event('scroll'))
    vi.advanceTimersByTime(20)
  }
  try {
    scroll(220)
    expect(writeTop).not.toHaveBeenCalled()
    current = true
    scroll(100)
    expect(writeTop).not.toHaveBeenCalled()
    scroll(102)
    expect(writeTop).not.toHaveBeenCalled()
    scroll(105)
    expect(writeTop).toHaveBeenCalledExactlyOnceWith(105)
  } finally {
    stop()
    vi.useRealTimers()
  }
})

function tallPanes(clientHeight = 100) {
  const source = document.createElement('div')
  const reader = document.createElement('div')
  const article = reader.appendChild(document.createElement('article'))
  for (const element of [source, reader]) {
    Object.defineProperties(element, { clientHeight: { value: clientHeight }, scrollHeight: { value: 17580, configurable: true } })
  }
  const state = EditorState.create({ doc: 'x\n'.repeat(1000) })
  const view = {
    scrollDOM: source, state, documentPadding: { top: 0 },
    lineBlockAtHeight(y: number) { return { from: Math.floor(y / 20) * 2, top: Math.floor(y / 20) * 20, height: 20 } },
    lineBlockAt(pos: number) { return { top: pos * 10, height: 20 } },
  }
  const anchor = (line: number, y: number) => {
    const node = article.appendChild(document.createElement('p'))
    node.dataset.sourceLine = String(line)
    node.getBoundingClientRect = () => new DOMRect(0, y - reader.scrollTop, 100, 10)
    return node
  }
  const scroll = (element: HTMLElement, top: number) => {
    element.scrollTop = top
    element.dispatchEvent(new Event('scroll'))
  }
  return { source, reader, article, view, anchor, scroll }
}

describe('persistent split scroll controller', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('initializes a split preview at the deep editor viewport and reports its line', () => {
    const { source, reader, view, anchor } = tallPanes()
    anchor(1, 0)
    anchor(875, 17480)
    source.scrollTop = 17480
    const report = vi.fn()
    const sync = createScrollSync(view, reader, report)
    try {
      vi.advanceTimersByTime(20)
      expect(reader.scrollTop).toBe(17480)
      expect(editorVisibleLine(view)).toBe(875)
      expect(readerLine(reader)).toBe(875)
      expect(report).toHaveBeenLastCalledWith(875)
    } finally {
      sync.dispose()
    }
  })

  it('keeps the first edit in place through stale preview, HTML replacement and a delayed clamp to zero', () => {
    const { source, reader, article, view, anchor, scroll } = tallPanes()
    source.scrollTop = 17480
    let current = false
    const report = vi.fn()
    const sync = createScrollSync(view, reader, report, { isCurrent: () => current })
    try {
      sync.notifyEditorActivity('edit')
      scroll(reader, 0)
      vi.advanceTimersByTime(120)
      expect(source.scrollTop).toBe(17480)
      expect(reader.scrollTop).toBe(0)
      expect(report).toHaveBeenLastCalledWith(875)

      article.replaceChildren()
      anchor(875, 17480)
      current = true
      sync.updatePreview({})
      scroll(reader, 0)
      vi.advanceTimersByTime(20)
      expect(source.scrollTop).toBe(17480)
      expect(reader.scrollTop).toBe(17480)

      vi.advanceTimersByTime(125)
      scroll(reader, 0)
      vi.advanceTimersByTime(20)
      expect(source.scrollTop).toBe(17480)
      expect(reader.scrollTop).toBe(17480)
    } finally {
      sync.dispose()
    }
  })

  it('uses the actual reading line on handoff even when the two panes reach different lines at the bottom', () => {
    const { source, reader, view, anchor } = tallPanes()
    anchor(1, 0)
    anchor(901, 10000)
    reader.scrollTop = 9000
    const sync = createScrollSync(view, reader, vi.fn(), { initialDriver: 'reader' })
    try {
      vi.advanceTimersByTime(20)
      expect(readerLine(reader)).toBe(811)
      expect(editorVisibleLine(view)).toBe(811)
      expect(source.scrollTop).toBe(16200)
    } finally {
      sync.dispose()
    }
  })

  it('catches up to the last editor scroll when the preview becomes current without another scroll', () => {
    const { source, reader, view, anchor, scroll } = tallPanes()
    anchor(801, 13000)
    let current = false
    const report = vi.fn()
    const sync = createScrollSync(view, reader, report, { isCurrent: () => current })
    try {
      for (const top of [6000, 10000, 16000]) {
        scroll(source, top)
        vi.advanceTimersByTime(24)
      }
      expect(reader.scrollTop).toBe(0)
      expect(report).toHaveBeenLastCalledWith(801)
      current = true
      sync.updatePreview({})
      vi.advanceTimersByTime(20)
      expect(reader.scrollTop).toBe(13000)
    } finally {
      sync.dispose()
    }
  })

  it('recovers from a preview clamp after the reader gesture expires, before its scroll event arrives', () => {
    const { source, reader, view, anchor, scroll } = tallPanes()
    anchor(401, 12000)
    const sync = createScrollSync(view, reader, vi.fn())
    try {
      reader.dispatchEvent(new Event('wheel'))
      scroll(reader, 9000)
      vi.advanceTimersByTime(150)
      expect(source.scrollTop).toBe(6000)

      sync.updatePreview({})
      reader.scrollTop = 0
      vi.advanceTimersByTime(20)
      expect(source.scrollTop).toBe(6000)
      expect(reader.scrollTop).toBe(9000)
    } finally {
      sync.dispose()
    }
  })

  it('ignores both programmatic echoes beyond the direction lock and within two pixels', () => {
    const { source, reader, view, anchor, scroll } = tallPanes()
    anchor(401, 12000)
    const report = vi.fn()
    const stop = connectScroll(view, reader, report)
    try {
      scroll(source, 8000)
      vi.advanceTimersByTime(160)
      expect(reader.scrollTop).toBe(12000)
      scroll(reader, 12002)
      vi.advanceTimersByTime(20)
      expect(report).toHaveBeenCalledTimes(1)
      expect(source.scrollTop).toBe(8000)

      reader.dispatchEvent(new Event('wheel'))
      scroll(reader, 6000)
      vi.advanceTimersByTime(160)
      expect(source.scrollTop).toBe(4000)
      scroll(source, 4002)
      vi.advanceTimersByTime(20)
      expect(report).toHaveBeenCalledTimes(2)
      expect(reader.scrollTop).toBe(6000)
    } finally {
      stop()
    }
  })

  it.each(['wheel', 'pointerdown', 'touchstart', 'keydown'])('%s lets a reader intent in its pane take over immediately', event => {
    const { source, reader, view, anchor, scroll } = tallPanes()
    const pane = document.createElement('div')
    pane.className = 'reader-pane'
    const find = pane.appendChild(document.createElement('input'))
    pane.append(reader)
    anchor(401, 12000)
    const sync = createScrollSync(view, reader, vi.fn())
    try {
      sync.notifyEditorActivity('edit')
      scroll(source, 8000)
      vi.advanceTimersByTime(20)
      expect(reader.scrollTop).toBe(12000)
      find.dispatchEvent(new Event(event, { bubbles: true }))
      scroll(reader, 6000)
      vi.advanceTimersByTime(20)
      expect(source.scrollTop).toBe(4000)
    } finally {
      sync.dispose()
    }
  })

  it('invalidates anchors and realigns after folds, rendering mutations and both panes resizing', async () => {
    const { source, reader, article, view, anchor, scroll } = tallPanes()
    const contentDOM = document.createElement('div')
    const fold = article.appendChild(document.createElement('button'))
    fold.className = 'code-fold'
    const node = anchor(401, 12000)
    let top = 12000
    node.getBoundingClientRect = () => new DOMRect(0, top - reader.scrollTop, 100, 10)
    const observe = vi.fn(), disconnect = vi.fn()
    let resize!: () => void
    const originalResize = globalThis.ResizeObserver
    vi.stubGlobal('ResizeObserver', class {
      observe = observe
      disconnect = disconnect
      constructor(callback: () => void) { resize = callback }
    })
    source.scrollTop = 8000
    const sync = createScrollSync({ ...view, contentDOM }, reader, vi.fn())
    try {
      vi.advanceTimersByTime(20)
      expect(reader.scrollTop).toBe(12000)
      expect(observe.mock.calls).toEqual([[reader], [contentDOM], [article]])

      fold.dispatchEvent(new Event('pointerdown', { bubbles: true }))
      fold.dataset.collapsed = 'true'
      top = 9000
      await Promise.resolve()
      scroll(reader, 0)
      vi.advanceTimersByTime(20)
      expect(source.scrollTop).toBe(8000)
      expect(reader.scrollTop).toBe(9000)

      node.replaceChildren(document.createElement('svg'))
      top = 10000
      await Promise.resolve()
      vi.advanceTimersByTime(20)
      expect(reader.scrollTop).toBe(10000)

      node.dataset.sourceLine = '801'
      await Promise.resolve()
      vi.advanceTimersByTime(20)
      expect(reader.scrollTop).toBe(5000)

      top = 14000
      resize()
      resize()
      vi.advanceTimersByTime(20)
      expect(reader.scrollTop).toBe(7000)
      expect(source.scrollTop).toBe(8000)

      reader.dispatchEvent(new Event('wheel'))
      scroll(reader, 3500)
      vi.advanceTimersByTime(20)
      expect(source.scrollTop).toBe(4000)
      top = 7000
      resize()
      vi.advanceTimersByTime(20)
      expect(source.scrollTop).toBe(8000)
      expect(reader.scrollTop).toBe(3500)
    } finally {
      sync.dispose()
      vi.stubGlobal('ResizeObserver', originalResize)
    }
    expect(disconnect).toHaveBeenCalledOnce()
  })

  it.each(['source', 'reader'] as const)('handles a single line with an unscrollable %s and disposes queued work', side => {
    const { source, reader, view, scroll } = tallPanes()
    Object.defineProperty({ source, reader }[side], 'scrollHeight', { value: 100 })
    const report = vi.fn()
    const sync = createScrollSync({
      ...view, state: EditorState.create(), lineBlockAtHeight: () => ({ from: 0, top: 0, height: 20 }),
    }, reader, report)
    try {
      vi.advanceTimersByTime(20)
      expect(report).toHaveBeenLastCalledWith(1)
      expect(source.scrollTop).toBe(0)
      expect(reader.scrollTop).toBe(0)
      sync.align('editor')
    } finally {
      sync.dispose()
    }
    scroll(source, 1)
    reader.appendChild(document.createElement('p'))
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(300)
    expect(report).toHaveBeenCalledOnce()
  })

  it.each(['pointerdown', 'touchstart'])('keeps the pending edit when the body receives %s during debounce', async event => {
    const { view, source, reader, article, anchor, scroll } = tallPanes()
    let current = true
    source.scrollTop = 16000
    const body = anchor(801, 14000)
    const sync = createScrollSync(view, reader, vi.fn(), { isCurrent: () => current })
    try {
      vi.advanceTimersByTime(20)
      expect(reader.scrollTop).toBe(14000)
      current = false
      source.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
      sync.notifyEditorActivity('edit')
      vi.advanceTimersByTime(80)
      body.dispatchEvent(new Event(event, { bubbles: true }))
      vi.advanceTimersByTime(40)
      article.replaceChildren()
      anchor(801, 15000)
      current = true
      sync.updatePreview({})
      scroll(reader, 0)
      await Promise.resolve()
      vi.advanceTimersByTime(20)
      expect(source.scrollTop).toBe(16000)
      expect(reader.scrollTop).toBe(15000)
    } finally {
      sync.dispose()
    }
  })

  it.each(['pointerdown', 'touchstart', 'keydown', 'mutation'])('protects the editor on a reader-driven fold via %s', async event => {
    const { view, source, reader, article, anchor, scroll } = tallPanes()
    const pre = article.appendChild(document.createElement('pre'))
    pre.className = 'reader-code'
    const fold = pre.appendChild(document.createElement('button'))
    fold.className = 'code-fold'
    const point = anchor(401, 12000)
    const sync = createScrollSync(view, reader, vi.fn())
    try {
      reader.dispatchEvent(new Event('wheel'))
      scroll(reader, 12000)
      vi.advanceTimersByTime(520)
      expect(source.scrollTop).toBe(8000)
      if (event !== 'mutation') {
        fold.dispatchEvent(new Event(event, { bubbles: true }))
        fold.click()
      }
      pre.dataset.collapsed = 'true'
      point.getBoundingClientRect = () => new DOMRect(0, 5000 - reader.scrollTop, 100, 10)
      Object.defineProperty(reader, 'scrollHeight', { value: 7100 })
      reader.scrollTop = 7000
      await Promise.resolve()
      scroll(reader, 7000)
      vi.advanceTimersByTime(20)
      expect(source.scrollTop).toBe(8000)
      expect(reader.scrollTop).toBe(5000)
      vi.advanceTimersByTime(300)
      scroll(reader, 0)
      vi.advanceTimersByTime(20)
      expect(reader.scrollTop).toBe(5000)
      expect(source.scrollTop).toBe(8000)
    } finally {
      sync.dispose()
    }
  })

  it('corrects late passive drift from either pane without fighting real touch and keyboard scrolling', () => {
    const { view, source, reader, article, anchor, scroll } = tallPanes()
    anchor(401, 12000)
    source.scrollTop = 8000
    const sync = createScrollSync(view, reader, vi.fn())
    try {
      vi.advanceTimersByTime(500)
      scroll(reader, 0)
      vi.advanceTimersByTime(20)
      expect(reader.scrollTop).toBe(12000)
      article.dispatchEvent(new Event('touchstart', { bubbles: true }))
      article.dispatchEvent(new Event('touchmove', { bubbles: true }))
      scroll(reader, 6000)
      vi.advanceTimersByTime(500)
      expect(source.scrollTop).toBe(4000)
      scroll(source, 100)
      vi.advanceTimersByTime(20)
      expect(source.scrollTop).toBe(4000)
      source.dispatchEvent(new Event('wheel'))
      scroll(source, 8000)
      vi.advanceTimersByTime(20)
      reader.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home' }))
      scroll(reader, 0)
      vi.advanceTimersByTime(20)
      expect(source.scrollTop).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      sync.dispose()
    }
  })

  it('interpolates a long unmarked tail using remaining scroll progress', () => {
    const { reader, anchor } = tallPanes()
    anchor(1, 0)
    reader.scrollTop = 8740
    expect(readerLine(reader, 1001)).toBe(501)
    anchor(101, 2520)
    reader.scrollTop = 10000
    expect(readerLine(reader, 1001)).toBe(551)
  })

  it('recognizes a search scroll after ReaderFind inserts its marks and a subsequent scrollbar drag', async () => {
    const { source, reader, view, article, anchor, scroll } = tallPanes()
    const pane = document.createElement('div')
    pane.className = 'reader-pane'
    const find = pane.appendChild(document.createElement('input'))
    pane.append(reader)
    source.scrollTop = 8000
    anchor(401, 12000)
    const sync = createScrollSync(view, reader, vi.fn())
    try {
      vi.advanceTimersByTime(20)
      find.dispatchEvent(new Event('input', { bubbles: true }))
      vi.advanceTimersByTime(100)
      article.appendChild(document.createElement('mark'))
      await Promise.resolve()
      scroll(reader, 6000)
      vi.advanceTimersByTime(20)
      expect(source.scrollTop).toBe(4000)
      source.dispatchEvent(new Event('wheel'))
      scroll(source, 8000)
      vi.advanceTimersByTime(20)
      Object.defineProperties(reader, { clientWidth: { value: 380 }, offsetWidth: { value: 400 } })
      reader.dispatchEvent(new MouseEvent('pointerdown', { clientX: 395 }))
      scroll(reader, 3000)
      vi.advanceTimersByTime(20)
      expect(source.scrollTop).toBe(2000)
    } finally {
      sync.dispose()
    }
  })

  it('retains reader geometry for editor-only resizes and ignores callbacks and methods after disposal', () => {
    const { view, source, reader, anchor } = tallPanes()
    const contentDOM = document.createElement('div')
    const bounds = vi.spyOn(anchor(401, 9000), 'getBoundingClientRect')
    const original = globalThis.ResizeObserver
    const disconnect = vi.fn()
    let resize!: (entries: { target: Element }[]) => void
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect = disconnect
      constructor(callback: typeof resize) { resize = callback }
    })
    const report = vi.fn()
    const sync = createScrollSync({ ...view, contentDOM }, reader, report)
    try {
      vi.advanceTimersByTime(20)
      source.scrollTop = 8000
      resize([{ target: contentDOM }])
      vi.advanceTimersByTime(20)
      expect(reader.scrollTop).toBe(9000)
      expect(bounds).toHaveBeenCalledOnce()
      resize([{ target: reader }])
      vi.advanceTimersByTime(20)
      expect(bounds).toHaveBeenCalledTimes(2)
      sync.dispose()
      sync.dispose()
      report.mockClear()
      resize([{ target: reader }])
      sync.updatePreview({})
      sync.align('reader')
      sync.notifyEditorActivity('edit')
      sync.notifyJump(99)
      expect(vi.getTimerCount()).toBe(0)
      expect(report).not.toHaveBeenCalled()
      expect(disconnect).toHaveBeenCalledOnce()
    } finally {
      sync.dispose()
      vi.stubGlobal('ResizeObserver', original)
    }
  })

  it.each(['wheel', 'touchmove', 'PageDown', 'find', 'wheel with clamp'])('keeps the reader scroll via %s during the preview debounce', event => {
    const { source, reader, article, view, anchor, scroll } = tallPanes()
    const pane = document.createElement('div')
    pane.className = 'reader-pane'
    const find = pane.appendChild(document.createElement('input'))
    pane.append(reader)
    anchor(401, 12000)
    source.scrollTop = 8000
    let current = true
    const report = vi.fn()
    const sync = createScrollSync(view, reader, report, { isCurrent: () => current })
    try {
      vi.advanceTimersByTime(20)
      expect(reader.scrollTop).toBe(12000)
      current = false
      source.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
      sync.notifyEditorActivity('edit')
      vi.advanceTimersByTime(60)
      if (event === 'find') find.dispatchEvent(new Event('input', { bubbles: true }))
      else if (event === 'PageDown') reader.dispatchEvent(new KeyboardEvent('keydown', { key: event }))
      else reader.dispatchEvent(new Event(event === 'wheel with clamp' ? 'wheel' : event))
      scroll(reader, 6000)
      vi.advanceTimersByTime(60)
      expect(source.scrollTop).toBe(8000)
      article.replaceChildren()
      anchor(401, 10000)
      current = true
      sync.updatePreview({})
      if (event === 'wheel with clamp') scroll(reader, 0)
      vi.advanceTimersByTime(20)
      expect(reader.scrollTop).toBe(6000)
      expect(source.scrollTop).toBe(4800)
      expect(report).toHaveBeenLastCalledWith(241)
      expect(sync.sampleLine()).toBe(241)
    } finally {
      sync.dispose()
    }
  })

  it.each([
    { clientWidth: 400, release: 'pointerup' },
    { clientWidth: 380, release: 'pointercancel' },
  ])('allows long scrollbar drags with clientWidth $clientWidth and releases on $release', ({ clientWidth, release }) => {
    const { source, reader, article, view, anchor, scroll } = tallPanes()
    Object.defineProperties(reader, { clientWidth: { value: clientWidth }, offsetWidth: { value: 400 } })
    const body = anchor(401, 12000)
    source.scrollTop = 8000
    const sync = createScrollSync(view, reader, vi.fn())
    try {
      vi.advanceTimersByTime(20)
      const button = article.appendChild(document.createElement('button'))
      for (const [target, x] of [[body, 200], [button, 395]] as const) {
        target.dispatchEvent(new MouseEvent('pointerdown', { clientX: x, bubbles: true }))
        scroll(reader, 0)
        vi.advanceTimersByTime(20)
        expect(source.scrollTop).toBe(8000)
        expect(reader.scrollTop).toBe(12000)
      }
      const handle = clientWidth === 400 ? article : reader
      handle.dispatchEvent(new MouseEvent('pointerdown', { clientX: 395, bubbles: true }))
      vi.advanceTimersByTime(100)
      sync.updatePreview({})
      vi.advanceTimersByTime(350)
      reader.scrollTop = 6000
      if (release === 'pointerup') window.dispatchEvent(new Event(release))
      reader.dispatchEvent(new Event('scroll'))
      vi.advanceTimersByTime(20)
      expect(reader.scrollTop).toBe(6000)
      expect(source.scrollTop).toBe(4000)
      if (release === 'pointercancel') window.dispatchEvent(new Event(release))
      source.dispatchEvent(new Event('wheel'))
      scroll(source, 8000)
      vi.advanceTimersByTime(350)
      scroll(reader, 0)
      vi.advanceTimersByTime(20)
      expect(source.scrollTop).toBe(8000)
      expect(reader.scrollTop).toBe(12000)
    } finally {
      sync.dispose()
    }
  })

  it('samples actual intent-driven displacement before the browser delivers scroll', () => {
    const { source, reader, view, anchor } = tallPanes()
    anchor(1, 0)
    anchor(401, 12000)
    source.scrollTop = 8000
    const sync = createScrollSync(view, reader, vi.fn())
    try {
      vi.advanceTimersByTime(20)
      reader.dispatchEvent(new Event('wheel'))
      reader.scrollTop = 6000
      expect(sync.sampleLine()).toBe(201)
      reader.scrollTop = 11999
      expect(sync.sampleLine()).toBe(401)
      reader.scrollTop = 6000
      vi.advanceTimersByTime(300)
      expect(sync.sampleLine()).toBe(401)
    } finally {
      sync.dispose()
    }
  })

  it('inverts CodeMirror line positions when a wheel reaches a still unrendered wrapped region', () => {
    const { source, reader, view, anchor } = tallPanes()
    anchor(1, 0)
    reader.scrollTop = 17480
    const measured = view.lineBlockAtHeight
    // CM estimates an unrendered gap by character offset, even for uneven line lengths.
    view.lineBlockAtHeight = y => y === 16400 ? { from: 818 * 2, top: y - 10, height: 20 } : measured(y)
    const sync = createScrollSync(view, reader, vi.fn(), { initialDriver: 'reader' })
    try {
      vi.advanceTimersByTime(20)
      source.dispatchEvent(new Event('wheel'))
      source.scrollTop = 16400
      expect(sync.sampleLine()).toBe(821)
    } finally {
      sync.dispose()
    }
  })

  it('does not overwrite the latest wheel position if a layout frame runs before scroll delivery', () => {
    const { source, reader, view, anchor } = tallPanes()
    anchor(401, 12000)
    reader.scrollTop = 12000
    const sync = createScrollSync(view, reader, vi.fn(), { initialDriver: 'reader' })
    try {
      vi.advanceTimersByTime(20)
      sync.notifyEditorActivity('layout')
      source.dispatchEvent(new Event('wheel'))
      source.scrollTop = 4000
      vi.advanceTimersByTime(20)
      expect(source.scrollTop).toBe(4000)
      expect(reader.scrollTop).toBe(6000)
      expect(sync.sampleLine()).toBe(201)
    } finally {
      sync.dispose()
    }
  })

  it('replays a fold after jump protection and cancels a second deferred alignment on disposal', async () => {
    const { source, reader, view, anchor } = tallPanes()
    const point = anchor(401, 12000)
    source.scrollTop = 8000
    const sync = createScrollSync(view, reader, vi.fn())
    try {
      vi.advanceTimersByTime(20)
      sync.notifyJump(401)
      vi.advanceTimersByTime(105)
      point.dataset.collapsed = 'true'
      point.getBoundingClientRect = () => new DOMRect(0, 7000 - reader.scrollTop, 100, 10)
      await Promise.resolve()
      vi.advanceTimersByTime(100)
      expect(reader.scrollTop).toBe(12000)
      vi.advanceTimersByTime(80)
      expect(source.scrollTop).toBe(8000)
      expect(reader.scrollTop).toBe(7000)
      expect(vi.getTimerCount()).toBe(0)
      sync.notifyJump(401)
      point.dataset.collapsed = 'false'
      await Promise.resolve()
      vi.advanceTimersByTime(40)
      expect(vi.getTimerCount()).toBe(1)
    } finally {
      sync.dispose()
    }
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([0, 80])('uses the scrollable editor end throughout a sparse handoff and first edit with %ipx padding', padding => {
    const { source, reader, view, anchor } = tallPanes()
    anchor(1, padding)
    reader.scrollTop = 14000
    let current = true
    const sync = createScrollSync(view, reader, vi.fn(), { initialDriver: 'reader', isCurrent: () => current })
    try {
      vi.advanceTimersByTime(20)
      expect(source.scrollTop).toBe(14000)
      expect(sync.sampleLine()).toBe(701)
      current = false
      sync.notifyEditorActivity('edit')
      vi.advanceTimersByTime(120)
      current = true
      sync.updatePreview({})
      vi.advanceTimersByTime(20)
      expect(reader.scrollTop).toBe(14000)
      expect(sync.sampleLine()).toBe(701)
    } finally {
      sync.dispose()
    }
  })

  it.each(['read', 'split'])('remeasures the handoff after the reader toolbar mounts in %s', mode => {
    const { source, reader, view, anchor } = tallPanes()
    const block = anchor(401, 12000)
    reader.scrollTop = 12000
    const sync = createScrollSync(mode === 'split' ? view : null, reader, vi.fn(), {
      initialDriver: 'reader', initialReaderLine: 401,
    })
    try {
      block.getBoundingClientRect = () => new DOMRect(0, 12026 - reader.scrollTop, 100, 10)
      reader.dispatchEvent(new Event('scroll'))
      vi.advanceTimersByTime(20)
      expect(reader.scrollTop).toBe(12026)
      expect(sync.sampleLine()).toBe(401)
      if (mode === 'split') expect(source.scrollTop).toBe(8000)
    } finally {
      sync.dispose()
    }
  })

  it('preserves line 401 when a 1px write is skipped at 16px per line', () => {
    const { source, reader, view, anchor } = tallPanes()
    anchor(1, 0)
    anchor(401, 6400)
    reader.scrollTop = 6399
    source.scrollTop = 8000
    const sync = createScrollSync(view, reader, vi.fn())
    try {
      vi.advanceTimersByTime(20)
      expect(reader.scrollTop).toBe(6399)
      expect(readerLine(reader)).toBe(401)
      sync.align('reader')
      vi.advanceTimersByTime(20)
      expect(sync.sampleLine()).toBe(401)
      expect(editorVisibleLine(view)).toBe(401)
      reader.scrollTop = 6398
      expect(readerLine(reader)).toBe(400)
    } finally {
      sync.dispose()
    }
  })

  it.each(['wheel', 'touchmove', 'PageDown', 'overlay', 'gutter'])('commits %s motion before native scroll delivery', event => {
    const { source, reader, view, anchor } = tallPanes()
    Object.defineProperties(reader, { offsetWidth: { value: 400 }, clientWidth: { value: event === 'gutter' ? 380 : 400 } })
    const point = anchor(401, 12000)
    source.scrollTop = 8000
    let current = true
    const sync = createScrollSync(view, reader, vi.fn(), { isCurrent: () => current })
    try {
      vi.advanceTimersByTime(20)
      expect(reader.scrollTop).toBe(12000)
      current = false
      sync.notifyEditorActivity('edit')
      vi.advanceTimersByTime(60)
      if (event === 'overlay' || event === 'gutter') reader.dispatchEvent(new MouseEvent('pointerdown', { clientX: 395 }))
      else if (event === 'PageDown') reader.dispatchEvent(new KeyboardEvent('keydown', { key: event }))
      else reader.dispatchEvent(new Event(event))
      reader.scrollTop = 6000
      vi.advanceTimersByTime(60)
      point.getBoundingClientRect = () => new DOMRect(0, 10000 - reader.scrollTop, 100, 10)
      current = true
      sync.updatePreview({})
      vi.advanceTimersByTime(20)
      expect(reader.scrollTop).toBe(6000)
      expect(source.scrollTop).toBe(4800)
      reader.dispatchEvent(new Event('scroll'))
      vi.advanceTimersByTime(300)
      expect(sync.sampleLine()).toBe(241)
      expect(reader.scrollTop).toBe(6000)
    } finally {
      sync.dispose()
    }
  })

  it.each(['before', 'after'])('keeps a pending find through a reset %s preview commit and a delayed hit', timing => {
    const { source, reader, view, anchor, scroll } = tallPanes()
    const pane = document.createElement('div')
    pane.className = 'reader-pane'
    const find = pane.appendChild(document.createElement('input'))
    pane.append(reader)
    anchor(401, 12000)
    source.scrollTop = 8000
    const sync = createScrollSync(view, reader, vi.fn())
    try {
      vi.advanceTimersByTime(20)
      find.dispatchEvent(new Event('input', { bubbles: true }))
      vi.advanceTimersByTime(60)
      if (timing === 'before') reader.scrollTop = 0
      sync.updatePreview({})
      scroll(reader, 0)
      vi.advanceTimersByTime(180)
      expect(source.scrollTop).toBe(8000)
      expect(reader.scrollTop).toBe(12000)
      scroll(reader, 6000)
      vi.advanceTimersByTime(20)
      expect(source.scrollTop).toBe(4000)
    } finally {
      sync.dispose()
    }
  })

  it.each(['touchstart', 'confirmed wheel'])('rejects a passive zero before preview commit after %s', event => {
    const { source, reader, view, anchor, scroll } = tallPanes()
    anchor(401, 12000)
    source.scrollTop = 8000
    let current = true
    const sync = createScrollSync(view, reader, vi.fn(), { isCurrent: () => current })
    try {
      vi.advanceTimersByTime(20)
      current = false
      sync.notifyEditorActivity('edit')
      vi.advanceTimersByTime(60)
      if (event === 'touchstart') reader.dispatchEvent(new Event('touchstart'))
      else {
        reader.dispatchEvent(new Event('wheel'))
        scroll(reader, 6000)
      }
      vi.advanceTimersByTime(60)
      reader.scrollTop = 0
      current = true
      sync.updatePreview({})
      vi.advanceTimersByTime(20)
      expect(source.scrollTop).toBe(event === 'touchstart' ? 8000 : 4000)
      expect(reader.scrollTop).toBe(event === 'touchstart' ? 12000 : 6000)
    } finally {
      sync.dispose()
    }
  })

  it('limits both scroll endpoints to line 1000 when bottom padding exceeds viewport height', () => {
    const { source, reader, view, anchor, scroll } = tallPanes(60)
    Object.defineProperty(source, 'scrollHeight', { value: 40 + 1000 * 20 + 80 })
    view.state = EditorState.create({ doc: 'x\n'.repeat(999) + 'x' })
    view.documentPadding.top = 40
    view.lineBlockAtHeight = y => {
      const index = Math.min(999, Math.floor(y / 20))
      return { from: index * 2, top: index * 20, height: 20 }
    }
    anchor(1, 0)
    source.scrollTop = 20060
    const report = vi.fn()
    const sync = createScrollSync(view, reader, report)
    try {
      vi.advanceTimersByTime(20)
      expect(editorVisibleLine(view)).toBe(1000)
      expect(reader.scrollTop).toBe(17520)
      reader.dispatchEvent(new Event('wheel'))
      scroll(reader, 17000)
      vi.advanceTimersByTime(20)
      reader.dispatchEvent(new Event('wheel'))
      scroll(reader, 17520)
      vi.advanceTimersByTime(20)
      expect(report).toHaveBeenLastCalledWith(1000)
      expect(sync.sampleLine()).toBe(1000)
      expect(source.scrollTop).toBe(20060)
    } finally {
      sync.dispose()
    }
  })
})
