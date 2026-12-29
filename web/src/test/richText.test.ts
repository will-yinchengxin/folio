import { expect, it, vi } from 'vitest'
import { buildRichTextHtml } from '../utils/export'
import { copyRichText } from '../utils/clipboard'

it('inlines both local image types, keeps task text and strips unsafe or interactive markup', async () => {
  const png = 'data:image/png;base64,iVBORw0KGgo='
  const asset = 'folio-asset://1234567890abcdef.png'
  const source = [
    '# 草稿', '', '- [x] 写作', '- [ ] 校对', '',
    '![本地](a%20b.png) ![集中](' + asset + ') ![缺图](missing.png) ![无效](bad.png)', '',
    '> 引用', '', '~~~js', 'const x = 1', '~~~', '', '|A|B|', '|---|---|', '|1|2|', '',
    '<script>alert(1)</script>', '', '<img onerror="bad()" src="file:///private">', '',
    '[link](javascript:bad)',
  ].join('\n')
  const html = await buildRichTextHtml(source, 'markdown', async path => {
    if (path === 'missing.png') throw Error('missing')
    return path === asset || path === 'a b.png' ? png : 'javascript:bad'
  }, '.md')
  const doc = new DOMParser().parseFromString(html, 'text/html')
  expect([...doc.images].map(img => img.src)).toEqual([png, png])
  expect(doc.querySelector('script,button,input,[onerror],[onload],[data-asset-src],a[href^="javascript:"]')).toBeNull()
  expect(doc.body.textContent).toMatch(/☑\s+写作[\s\S]*☐\s+校对/)
  expect(doc.body.textContent).toContain('缺图')
  expect(doc.body.textContent).toContain('无效')
  expect(doc.querySelector('pre')?.style.backgroundColor).toBeTruthy()
  expect(doc.querySelector('blockquote')?.style.borderLeft).toBeTruthy()
  expect(doc.querySelector('td')?.style.border).toBeTruthy()
})

function blobText(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsText(blob)
  })
}

class Item {
  constructor(readonly data: Record<string, Blob | Promise<Blob>>) {}
}

it('writes the HTML and original plain text together in a single clipboard item', async () => {
  const notify = vi.fn()
  const write = vi.fn(async (_items: Item[]) => {})
  Object.defineProperty(globalThis, 'ClipboardItem', { configurable: true, value: Item })
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } })
  try {
    expect(await copyRichText('<b>稿</b>', '**稿**', notify)).toBe(true)
    expect(write).toHaveBeenCalledOnce()
    const [{ data }] = write.mock.calls[0][0]
    expect((await data['text/html']).type).toBe('text/html')
    expect((await data['text/plain']).type).toBe('text/plain')
    expect(await blobText(await data['text/html'])).toBe('<b>稿</b>')
    expect(await blobText(await data['text/plain'])).toBe('**稿**')
    expect(notify).toHaveBeenCalledExactlyOnceWith('已复制为富文本')
  } finally {
    Reflect.deleteProperty(navigator, 'clipboard')
    Reflect.deleteProperty(globalThis, 'ClipboardItem')
  }
})

it.each(['unsupported', 'denied', 'failure'])('restores selection, focus and DOM after fallback (%s)', async mode => {
  Object.defineProperty(globalThis, 'ClipboardItem', { configurable: true, value: mode === 'unsupported' ? undefined : Item })
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write: async () => { throw Error('denied') } } })
  const original = document.createElement('button')
  original.textContent = 'old text'
  document.body.append(original)
  original.focus()
  const selection = window.getSelection()!
  selection.setBaseAndExtent(original.firstChild!, 3, original.firstChild!, 0)
  const notify = vi.fn()
  let captured = ''
  const exec = vi.fn(() => {
    captured = selection.toString()
    if (mode === 'failure') throw Error('blocked')
    return true
  })
  Object.defineProperty(document, 'execCommand', { configurable: true, value: exec })
  try {
    const ok = mode !== 'failure'
    expect(await copyRichText('<b>new</b>', 'new', notify)).toBe(ok)
    expect(exec).toHaveBeenCalledExactlyOnceWith('copy')
    expect(captured).toBe('new')
    expect(selection.toString()).toBe('old')
    expect(selection.anchorOffset).toBe(3)
    expect(selection.focusOffset).toBe(0)
    expect(original).toHaveFocus()
    expect(document.body.children).toHaveLength(1)
    expect(notify).toHaveBeenCalledExactlyOnceWith(ok ? '已复制为富文本' : '复制富文本失败，请改用导出 HTML 或手动复制')
  } finally {
    original.remove()
    Reflect.deleteProperty(document, 'execCommand')
    Reflect.deleteProperty(navigator, 'clipboard')
    Reflect.deleteProperty(globalThis, 'ClipboardItem')
  }
})

it('initiates the clipboard write before lazy rich HTML is ready', async () => {
  let ready!: (value: string) => void
  const html = new Promise<string>(resolve => { ready = resolve })
  const notify = vi.fn()
  const write = vi.fn(async ([item]: Item[]) => {
    expect(await blobText(await item.data['text/html'])).toBe('<b>loaded</b>')
    expect(await blobText(await item.data['text/plain'])).toBe('loaded')
  })
  Object.defineProperty(globalThis, 'ClipboardItem', { configurable: true, value: Item })
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } })
  try {
    const completion = copyRichText(html, 'loaded', notify)
    expect(write).toHaveBeenCalledOnce()
    expect(notify).not.toHaveBeenCalled()
    ready('<b>loaded</b>')
    await expect(completion).resolves.toBe(true)
    expect(notify).toHaveBeenCalledExactlyOnceWith('已复制为富文本')
  } finally {
    Reflect.deleteProperty(navigator, 'clipboard')
    Reflect.deleteProperty(globalThis, 'ClipboardItem')
  }
})
