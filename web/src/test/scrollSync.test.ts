import { EditorState } from '@codemirror/state'
import { expect, it, vi } from 'vitest'
import { connectScroll } from '../features/reader/scrollSync'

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
