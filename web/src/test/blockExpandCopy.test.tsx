import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../App'
import { MarkdownReader } from '../features/reader/MarkdownReader'
import { copyTableContent, stripFindMarks, tableDimensions, tableToMarkdown, tableToTsv } from '../features/reader/blockExtract'
import { createWorkbenchStore, WorkbenchContext, type WorkbenchStore } from '../store/workbenchStore'
import { renderDocument, type RenderedDocument } from '../utils/document'
import { buildExportHtml, buildRichTextHtml } from '../utils/export'
import { printTab } from '../utils/exportActions'
import { alpha, beta, docResponse, fakeBackend } from './fixtures'

const tableSource = '| 参数 | 说明 | 端口 |\n| :--- | :---: | ---: |\n| `a\\|b` | [text](https://example.test) | 8472 |'
const tableTsv = '参数\t说明\t端口\na|b\ttext\t8472'
const tableMarkdown = '| 参数 | 说明 | 端口 |\n| :--- | :---: | ---: |\n| a\\|b | text | 8472 |'
const wideLine = 'k -n lab get cep  ' + '0123456789'.repeat(100)
const codeSource = (source: string, lang = 'text') => ['```' + lang, source, '```'].join('\n')
const controls = '.table-actions, .expand-code, .block-modal-backdrop'
const failure = '无法访问剪贴板，请手动复制'
const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
const clipboardItemDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'ClipboardItem')
let store: WorkbenchStore | undefined

function prepare(text: string, content = renderDocument(text, 'markdown', { interactive: true })) {
  const readerStore = store = createWorkbenchStore(fakeBackend().client)
  const onReader = () => {}
  const view = (docId: string, source: string, rendered: RenderedDocument) =>
    <WorkbenchContext.Provider value={readerStore}>
      <MarkdownReader content={rendered} text={source} docId={docId} jump={null} onReader={onReader} />
    </WorkbenchContext.Provider>
  const mounted = render(view(alpha, text, content))
  function switchTo(docId: string, source = text) {
    const rendered = source === text ? content : renderDocument(source, 'markdown', { interactive: true })
    mounted.rerender(view(docId, source, rendered))
  }
  return { ...mounted, switchTo, store: readerStore }
}

function clipboard(rich = true) {
  const write = vi.fn(async (_items: ClipboardItem[]) => {})
  const writeText = vi.fn(async (_text: string) => {})
  class Item {
    constructor(public data: Record<string, Blob | Promise<Blob>>) {}
  }
  Object.defineProperty(globalThis, 'ClipboardItem', { configurable: true, value: rich ? Item : undefined })
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write, writeText } })
  async function read(type: string): Promise<string> {
    const [item] = write.mock.lastCall![0] as unknown as Item[]
    const blob = await item.data[type]
    return new Promise(resolve => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.readAsText(blob)
    })
  }
  return { write, writeText, read }
}

function parseTable(contents: string) {
  const table = document.createElement('table')
  table.innerHTML = contents
  return table
}

const click = (target: Element) => act(async () => { fireEvent.click(target) })
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms))

function pendingWrite() {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

afterEach(() => {
  store?.dispose()
  store = undefined
  if (clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', clipboardDescriptor)
  else Reflect.deleteProperty(navigator, 'clipboard')
  if (clipboardItemDescriptor) Object.defineProperty(globalThis, 'ClipboardItem', clipboardItemDescriptor)
  else Reflect.deleteProperty(globalThis, 'ClipboardItem')
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('table extraction and clipboard', () => {
  it('clones search marks away, preserves authored highlights, and normalizes rich cell whitespace', async () => {
    const { read, writeText } = clipboard()
    const table = parseTable('<thead><tr><th align="left">Key</th><th style="text-align:center">Value</th><th align="right">Port</th></tr></thead>' +
      '<tbody><tr><td><code><mark class="find-hit">a|b</mark></code></td>' +
      '<td><a href="https://example.test" tabindex="0" data-tooltip="Link"><mark class="current-hit">one</mark></a>' +
      '<br> two\n  <mark>three</mark></td><td><button class="wiki-link" data-wikilink="Notes">8472</button></td></tr></tbody>')
    const clean = stripFindMarks(table)
    expect(clean.querySelectorAll('mark')).toHaveLength(1)
    expect(clean.querySelector('mark')).toHaveTextContent('three')
    expect(table.querySelectorAll('mark')).toHaveLength(3)
    expect(tableDimensions(table)).toEqual({ rows: 2, cols: 3 })
    expect(tableToTsv(table)).toBe('Key\tValue\tPort\na|b\tone two three\t8472')
    expect(tableToMarkdown(table)).toBe('| Key | Value | Port |\n| :--- | :---: | ---: |\n| a\\|b | one two three | 8472 |')
    const notify = vi.fn()
    await expect(copyTableContent(table, notify)).resolves.toBe(true)
    const html = await read('text/html')
    expect(html).toContain('<code>a|b</code>')
    expect(html).toContain('<a href="https://example.test">one</a><br>')
    expect(html).toContain('<mark>three</mark>')
    expect(html).not.toMatch(/find-hit|current-hit|data-|tabindex|<button/)
    expect(await read('text/plain')).toBe(tableToTsv(table))
    expect(writeText).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it('handles empty, single-column and ragged rows', () => {
    const empty = parseTable('')
    expect(tableDimensions(empty)).toEqual({ rows: 0, cols: 0 })
    expect(tableToMarkdown(empty)).toBe('')
    expect(tableToTsv(empty)).toBe('')
    expect(tableToMarkdown(parseTable('<tr><th>Only</th></tr>'))).toBe('| Only |\n| --- |')
    expect(tableToMarkdown(parseTable('<tr><th><code>&lt;value&gt; *literal*</code></th></tr>')))
      .toBe('| \\<value\\> \\*literal\\* |\n| --- |')
    const ragged = parseTable('<tr><th>Key</th></tr><tr><td>x</td><td>y</td></tr>')
    expect(tableDimensions(ragged)).toEqual({ rows: 2, cols: 2 })
    expect(tableToMarkdown(ragged)).toBe('| Key |  |\n| --- | --- |\n| x | y |')
  })

  it('places spans and missing cells in the same logical columns for all formats', () => {
    const table = parseTable('<thead><tr><th colspan="2" align="center">Item</th><th align="right">Price</th></tr></thead>' +
      '<tbody><tr><td colspan="2">Product</td><td>19</td></tr>' +
      '<tr><td>A</td><td rowspan="2">Group</td><td>7</td></tr>' +
      '<tr><td>B</td><td>8</td></tr><tr><td>C</td></tr></tbody>')
    expect(tableDimensions(table)).toEqual({ rows: 5, cols: 3 })
    expect(tableToTsv(table)).toBe('Item\t\tPrice\nProduct\t\t19\nA\tGroup\t7\nB\t\t8\nC\t\t')
    expect(tableToMarkdown(table)).toBe([
      '| Item |  | Price |', '| :---: | :---: | ---: |', '| Product |  | 19 |',
      '| A | Group | 7 |', '| B |  | 8 |', '| C |  |  |',
    ].join('\n'))
  })

  it('bounds spans, respects row groups and handles a zero row span', () => {
    const table = parseTable('<tbody><tr><td rowspan="0" colspan="2">A</td></tr><tr><td>B</td></tr></tbody>' +
      '<tbody><tr><td>C</td></tr></tbody>')
    expect(tableToTsv(table)).toBe('A\t\t\n\t\tB\nC\t\t')
    const oversized = parseTable('<tr><td colspan="1000" rowspan="65534">A</td></tr>' + '<tr><td>B</td></tr>'.repeat(64))
    expect(tableDimensions(oversized)).toEqual({ rows: 65, cols: 65 })
    const rows = tableToTsv(oversized).split('\n')
    expect(rows[63]).toBe('\t'.repeat(64) + 'B')
    expect(rows[64]).toBe('B' + '\t'.repeat(64))
  })

  it.each([3, 0])('preserves column 65 with rowspan="%i" when a capped colspan overlaps it', rowspan => {
    const table = parseTable('<tbody><tr><th colspan="64" align="left">L</th>' +
      `<th rowspan="${rowspan}" align="right">R</th><th align="center">H</th><th>I</th></tr>` +
      '<tr><td>A</td><td colspan="65">B</td><td>C</td><td>D</td></tr>' +
      '<tr><td colspan="64">F</td><td>G</td></tr></tbody>')
    const expectedRows = [
      ['L', ...Array<string>(63).fill(''), 'R', 'H', 'I'],
      ['A', 'B', ...Array<string>(63).fill(''), 'C', 'D'],
      ['F', ...Array<string>(64).fill(''), 'G', ''],
    ]
    const alignment = [...Array<string>(64).fill(':---'), '---:', ':---:', '---']
    const format = (cells: string[]) => '| ' + cells.join(' | ') + ' |'
    expect(tableDimensions(table)).toEqual({ rows: 3, cols: 67 })
    expect(tableToTsv(table).split('\n').map(row => row.split('\t'))).toEqual(expectedRows)
    expect(tableToMarkdown(table).split('\n')).toEqual([
      format(expectedRows[0]), format(alignment), format(expectedRows[1]), format(expectedRows[2]),
    ])
  })

  it('uses visual math once when TeX is absent and preserves images in rich copies', async () => {
    const { read } = clipboard()
    const table = parseTable('<tr><th>Check</th><th>Math</th></tr>' +
      '<tr><td><img alt="通过" src="https://example.test/ok.png"></td>' +
      '<td><span class="katex"><span class="katex-mathml">duplicate</span><span class="katex-html">x²</span></span></td></tr>')
    expect(tableToTsv(table)).toBe('Check\tMath\n通过\tx²')
    expect(tableToMarkdown(table)).toContain('| 通过 | x² |')
    await copyTableContent(table, vi.fn())
    expect(await read('text/html')).toContain('<img alt="通过" src="https://example.test/ok.png">')
    expect(await read('text/plain')).toBe('Check\tMath\n通过\tx²')
    expect(table.querySelector('.katex-mathml')).toHaveTextContent('duplicate')
  })

  it('drops authenticated image URLs even without a path or resolver and keeps safe image sources', async () => {
    const { read } = clipboard()
    const table = parseTable('<tr><td>' + [
      '<img alt="local" data-asset-src="assets/a.png" src="https://example.test/local.png">',
      '<img alt="raw" src="http://localhost:8080/api/v1/assets/raw?path=private.png">',
      '<img alt="legacy" src="/api/asset?path=private.png">',
      '<img alt="secret" src="https://cdn.test/a.png?token=secret">',
      '<img alt="wrapped" src="https://cdn.test/a.png?TO&#9;KEN=secret">',
      '<img alt="normalized" src="https://cdn.test/token=secret/../a.png">',
      '<img alt="embedded" src="data:image/png;base64,AAAA">',
      '<img alt="public" src="https://cdn.test/a.png" srcset="/api/asset?token=secret">',
    ].join(' ') + '</td></tr>')
    await expect(copyTableContent(table, vi.fn())).resolves.toBe(true)
    const html = await read('text/html')
    expect(html).not.toMatch(/token=|\/api\/|data-asset-src|srcset|private\.png/i)
    const doc = new DOMParser().parseFromString(html, 'text/html')
    expect(doc.body.textContent).toContain('local raw legacy secret wrapped normalized')
    expect(Array.from(doc.images, img => img.src)).toEqual(['data:image/png;base64,AAAA', 'https://cdn.test/a.png'])
  })

  it('falls back to TSV after a rejected rich write and reports failure when both writes fail', async () => {
    const { write, writeText } = clipboard()
    const table = parseTable('<tr><th>A</th><th>B</th></tr>')
    const notify = vi.fn()
    write.mockRejectedValue(new Error('Rich write denied'))
    await expect(copyTableContent(table, notify)).resolves.toBe(true)
    expect(writeText).toHaveBeenCalledWith('A\tB')
    expect(notify).not.toHaveBeenCalled()
    writeText.mockRejectedValue(new Error('Text write denied'))
    await expect(copyTableContent(table, notify)).resolves.toBe(false)
    expect(notify).toHaveBeenCalledExactlyOnceWith(failure)
  })
})

describe('reader block actions', () => {
  it.each(['reader', 'modal'])('embeds workspace table images before sharing from the %s', async location => {
    const { read, write } = clipboard()
    const central = 'folio-asset://0123456789abcdef.png'
    const text = [
      '| Images |', '| --- |',
      '| ![local](assets/100%25.png) ![central](' + central + ') ![missing](lost.png) ![invalid](bad.png) |',
    ].join('\n')
    const { client } = fakeBackend()
    const reader = prepare(text, renderDocument(text, 'markdown', {
      interactive: true, assetUrl: path => client.assetUrl(alpha, path),
    }))
    const readImage = vi.fn(async (_id: string, path: string) => {
      if (path === 'lost.png') throw Error('missing')
      if (path === 'bad.png') return 'https://localhost/api/asset?token=unsafe'
      return path === central ? 'data:image/png;base64,AAAA' : 'data:image/jpeg;base64,BBBB'
    })
    reader.store.setState({ readImage })
    if (location === 'modal') fireEvent.click(screen.getByRole('button', { name: '展开查看表格' }))
    const scope = location === 'modal' ? screen.getByRole('dialog') : reader.container
    const copy = within(scope).getByRole('button', { name: '复制表格' })
    fireEvent.click(copy)
    expect(write).toHaveBeenCalledOnce()
    await waitFor(() => expect(copy).toHaveAttribute('data-copied', 'true'))
    expect(readImage.mock.calls).toEqual(['assets/100%.png', central, 'lost.png', 'bad.png'].map(path => [alpha, path]))
    const html = await read('text/html')
    expect(html).not.toMatch(/token=|\/api\/v1\/assets\/raw|\/api\/asset|data-asset-src|folio-asset:/i)
    const doc = new DOMParser().parseFromString(html, 'text/html')
    expect(Array.from(doc.images, img => img.src)).toEqual(['data:image/jpeg;base64,BBBB', 'data:image/png;base64,AAAA'])
    expect(doc.body.textContent).toContain('missing invalid')
    expect(await read('text/plain')).toBe('Images\nlocal central missing invalid')
    expect(reader.container.querySelector('table img')).toHaveAttribute('src', client.assetUrl(alpha, 'assets/100%.png'))
  })

  it('cancels pending table image reads and TSV fallback when the document changes', async () => {
    const { read, write, writeText } = clipboard()
    const pending = pendingWrite()
    const text = '| Images |\n| --- |\n| ![first](one.png) ![second](two.png) |'
    const reader = prepare(text, renderDocument(text, 'markdown', { interactive: true, assetUrl: path => '/image/' + path }))
    const readImage = vi.fn(async () => { await pending.promise; return 'data:image/png;base64,AAAA' })
    reader.store.setState({ readImage })
    fireEvent.click(screen.getByRole('button', { name: '复制表格' }))
    expect(write).toHaveBeenCalledOnce()
    reader.switchTo(beta)
    await act(async () => pending.resolve())
    await expect(read('text/html')).rejects.toThrow('Table copy superseded')
    expect(readImage).toHaveBeenCalledExactlyOnceWith(alpha, 'one.png')
    expect(writeText).not.toHaveBeenCalled()
    expect(reader.store.getState().toast).toBeNull()
  })

  it('round-trips a literal percent in a workspace lightbox reference', async () => {
    const { writeText } = clipboard(false)
    const text = '![示例](assets/100%.png)'
    const options = { interactive: true, assetUrl: (path: string) => '/image/' + encodeURIComponent(path) }
    prepare(text, renderDocument(text, 'markdown', options))
    fireEvent.click(screen.getByAltText('示例'))
    await click(screen.getByRole('button', { name: '复制图片引用' }))
    expect(writeText).toHaveBeenCalledExactlyOnceWith('![示例](assets/100%25.png)')
    expect(renderDocument(writeText.mock.calls[0][0], 'markdown', options).assetPaths).toEqual(['assets/100%.png'])
  })

  it.each(['read', 'split'] as const)('opens a short and a folded block in %s view, wraps and copies full source, and traps focus', async mode => {
    const { writeText } = clipboard(false)
    const long = Array.from({ length: 25 }, (_, i) => `line ${i + 1}`).join('\n')
    const backend = fakeBackend({ fontSize: 'lg' })
    backend.docs.set(alpha, docResponse(alpha, codeSource(wideLine, '') + '\n\n' + codeSource(long)))
    store = createWorkbenchStore(backend.client)
    await store.getState().bootstrap()
    store.getState().setView(mode)
    store.setState(state => ({ uiPrefs: { ...state.uiPrefs, font: 'mono' } }))
    const { container } = render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
    const reader = container.querySelector('.canvas-reader')!
    const [shortTrigger, longTrigger] = within(reader as HTMLElement).getAllByRole('button', { name: '宽屏查看代码' })
    expect(shortTrigger).toHaveTextContent('宽屏')
    expect(shortTrigger).toHaveAttribute('data-tooltip', '宽屏展开查看')
    expect(longTrigger.closest('pre')).toHaveAttribute('data-collapsed', 'true')

    fireEvent.click(shortTrigger)
    expect(screen.getByRole('dialog')).toHaveTextContent('1 行')
    expect(screen.getByRole('dialog').querySelector('code')?.textContent).toBe(wideLine + '\n')
    fireEvent.click(screen.getByRole('dialog').parentElement!)
    expect(shortTrigger).toHaveFocus()

    fireEvent.click(longTrigger)
    const dialog = screen.getByRole('dialog', { name: '展开代码' })
    const actions = within(dialog)
    const wrap = actions.getByRole('button', { name: '自动换行' })
    const close = actions.getByRole('button', { name: '关闭' })
    const region = actions.getByRole('region', { name: '展开内容，可滚动查看' })
    expect(dialog.parentElement).toHaveAttribute('data-font', 'mono')
    expect(dialog.parentElement).toHaveAttribute('data-font-size', 'lg')
    expect(dialog).toHaveTextContent('25 行')
    expect(region.querySelector('code')?.textContent).toBe(long + '\n')
    expect(region).toHaveAttribute('data-wrap', 'false')
    expect(close).toHaveFocus()
    expect(container).toHaveAttribute('inert')

    wrap.focus()
    fireEvent.keyDown(wrap, { key: 'Tab', shiftKey: true })
    expect(region).toHaveFocus()
    fireEvent.keyDown(region, { key: 'Tab' })
    expect(wrap).toHaveFocus()
    fireEvent.click(wrap)
    expect(wrap).toHaveAttribute('aria-pressed', 'true')
    expect(region).toHaveAttribute('data-wrap', 'true')
    await click(actions.getByRole('button', { name: '复制代码' }))
    expect(writeText).toHaveBeenCalledExactlyOnceWith(long)
    expect(actions.getByRole('button', { name: '已复制' })).toHaveAttribute('data-copied', 'true')
    fireEvent.keyDown(close, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(container).not.toHaveAttribute('inert')
    expect(longTrigger).toHaveFocus()
  })

  it('refreshes a code modal when cold highlighting updates the original block', async () => {
    const text = codeSource('const port = 8472', 'js')
    const initial = renderDocument(text, 'markdown', { interactive: true })
    expect(initial.enhanced).toBeDefined()
    const { container } = prepare(text, initial)
    const copy = container.querySelector('.copy-code')
    fireEvent.click(screen.getByRole('button', { name: '宽屏查看代码' }))
    const dialog = screen.getByRole('dialog')
    expect(dialog.querySelector('.hljs-keyword')).toBeNull()
    await act(async () => { await initial.enhanced })
    expect(dialog.querySelector('.hljs-keyword')).toHaveTextContent('const')
    expect(container.querySelector('.copy-code')).toBe(copy)
    expect(within(dialog).getByRole('button', { name: '关闭' })).toHaveFocus()
  })

  it('updates the open second table on cold KaTeX enhancement and copies a single expression', async () => {
    const { read, writeText } = clipboard()
    const text = tableSource + '\n\n| Formula | Status |\n| --- | --- |\n| $x^2$ | ![通过](https://example.test/ok.png) |'
    const content = renderDocument(text, 'markdown', { interactive: true })
    expect(content.enhanced).toBeDefined()
    const { container } = prepare(text, content)
    const header = container.querySelectorAll('.table-scroll')[1].querySelector('th')!
    header.innerHTML = '<mark class="find-hit">Formula</mark>'
    fireEvent.click(screen.getAllByRole('button', { name: '展开查看表格' })[1])
    const dialog = screen.getByRole('dialog')
    expect(dialog.querySelector('.katex')).toBeNull()
    await act(async () => { await content.enhanced })
    expect(dialog.querySelector('.katex annotation')).toHaveTextContent('x^2')
    expect(dialog.querySelector('mark')).toBeNull()
    expect(dialog).toHaveTextContent('2 行 × 2 列')
    expect(within(dialog).getByRole('button', { name: '关闭' })).toHaveFocus()
    await click(within(dialog).getByRole('button', { name: '复制表格' }))
    expect(await read('text/plain')).toBe('Formula\tStatus\nx^2\t通过')
    const html = await read('text/html')
    expect(html).toContain('class="katex"')
    expect(html).toContain('alt="通过"')
    expect(html).not.toContain('<mark')
    await click(within(dialog).getByRole('button', { name: '复制 Markdown' }))
    expect(writeText).toHaveBeenCalledExactlyOnceWith('| Formula | Status |\n| --- | --- |\n| x^2 | 通过 |')
  })

  it('keeps standalone code line endings when copying from the modal', async () => {
    const { writeText } = clipboard(false)
    const text = 'first\r\nsecond\r\n'
    prepare(text, renderDocument(text, 'code', { interactive: true }))
    fireEvent.click(screen.getByRole('button', { name: '宽屏查看代码' }))
    expect(screen.getByRole('dialog').querySelectorAll('.code-row')).toHaveLength(3)
    await click(screen.getByRole('button', { name: '复制代码' }))
    expect(writeText).toHaveBeenCalledExactlyOnceWith(text)
  })

  it('copies and expands a table with intact anchors, rich HTML, aligned Markdown and timed feedback', async () => {
    const { read, writeText } = clipboard()
    const reader = prepare('Intro\n\n' + tableSource)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const block = reader.container.querySelector('.table-block')!
    const frame = block.querySelector('.table-scroll')!
    expect(block).not.toHaveAttribute('data-source-line')
    expect(frame).toHaveAttribute('data-source-line', '3')
    expect(frame.firstElementChild).toBe(frame.querySelector('table'))
    const actions = screen.getByRole('toolbar', { name: '表格操作' })
    expect(actions).toHaveClass('reader-controls')
    const copy = within(actions).getByRole('button', { name: '复制表格' })
    copy.focus()
    await click(copy)
    expect(copy).toHaveAttribute('data-copied', 'true')
    expect(reader.store.getState().toast?.message).toBe('已复制表格')
    expect(await read('text/plain')).toBe(tableTsv)
    expect(await read('text/html')).toContain('<code>a|b</code>')
    advance(1000)
    await click(copy)
    advance(1799)
    expect(copy).toHaveAttribute('data-copied', 'true')
    advance(1)
    expect(copy).not.toHaveAttribute('data-copied')

    const expand = within(actions).getByRole('button', { name: '展开查看表格' })
    fireEvent.click(expand)
    const dialog = screen.getByRole('dialog', { name: '展开表格' })
    expect(dialog).toHaveTextContent('2 行 × 3 列')
    expect(dialog.querySelectorAll('.block-modal-body table > thead th')).toHaveLength(3)
    await click(within(dialog).getByRole('button', { name: '复制表格' }))
    expect(await read('text/plain')).toBe(tableTsv)
    await click(within(dialog).getByRole('button', { name: '复制 Markdown' }))
    expect(writeText).toHaveBeenCalledExactlyOnceWith(tableMarkdown)
    advance(1800)
    expect(within(dialog).getByRole('button', { name: '复制 Markdown' })).not.toHaveAttribute('data-copied')
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }))
    expect(expand).toHaveFocus()
  })

  it('excludes reader controls from search and strips search marks from both expanded blocks and clipboard output', async () => {
    const { read, writeText } = clipboard()
    const reader = prepare(codeSource('some text') + '\n\n' + tableSource)
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true })
    fireEvent.change(screen.getByRole('textbox', { name: '文内查找' }), { target: { value: 'text' } })
    await waitFor(() => expect(reader.container.querySelectorAll('mark.find-hit')).toHaveLength(2))
    expect(reader.container.querySelector('.code-bar mark')).toBeNull()
    expect(reader.container.querySelector('.table-actions mark')).toBeNull()
    await click(screen.getByRole('button', { name: '复制' }))
    expect(writeText).toHaveBeenCalledWith('some text')
    fireEvent.click(screen.getByRole('button', { name: '宽屏查看代码' }))
    expect(screen.getByRole('dialog').querySelector('mark')).toBeNull()
    fireEvent.keyDown(screen.getByRole('button', { name: '关闭' }), { key: 'Escape' })
    expect(screen.getByRole('textbox', { name: '文内查找' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '展开查看表格' }))
    const dialog = screen.getByRole('dialog')
    expect(dialog.querySelector('mark')).toBeNull()
    await click(within(dialog).getByRole('button', { name: '复制表格' }))
    expect(await read('text/html')).not.toContain('<mark')
    expect(await read('text/plain')).toBe(tableTsv)
    expect(reader.container.querySelectorAll('mark.find-hit')).toHaveLength(2)
  })

  it('blocks a late TSV fallback from document A after copying in document B', async () => {
    const { write, writeText } = clipboard()
    const old = pendingWrite()
    write.mockReturnValueOnce(old.promise)
    const reader = prepare(tableSource)
    fireEvent.click(screen.getByRole('button', { name: '复制表格' }))
    expect(write).toHaveBeenCalledOnce()
    reader.switchTo(beta, codeSource('document B'))
    await click(screen.getByRole('button', { name: '复制' }))
    await act(async () => old.reject(new Error('Denied')))
    expect(writeText).toHaveBeenCalledExactlyOnceWith('document B')
    expect(reader.store.getState().toast).toBeNull()
  })

  it.each(['modal copy', 'modal close', 'unmount'] as const)('cancels stale rich fallback after %s', async action => {
    const { write, writeText } = clipboard()
    const old = pendingWrite()
    write.mockReturnValueOnce(old.promise)
    const reader = prepare(tableSource)
    if (action === 'modal copy') fireEvent.click(screen.getByRole('button', { name: '复制表格' }))
    fireEvent.click(screen.getByRole('button', { name: '展开查看表格' }))
    const dialog = within(screen.getByRole('dialog'))
    if (action === 'modal copy') await click(dialog.getByRole('button', { name: '复制 Markdown' }))
    else {
      fireEvent.click(dialog.getByRole('button', { name: '复制表格' }))
      if (action === 'modal close') fireEvent.click(dialog.getByRole('button', { name: '关闭' }))
      else reader.unmount()
    }
    expect(write).toHaveBeenCalledOnce()
    await act(async () => old.reject(new Error('Denied')))
    if (action === 'modal copy') expect(writeText).toHaveBeenCalledExactlyOnceWith(tableMarkdown)
    else expect(writeText).not.toHaveBeenCalled()
    expect(reader.store.getState().toast).toBeNull()
  })

  it.each(['reader', 'modal'] as const)('keeps the latest failure after an earlier success resolves late in the %s', async location => {
    const { write, writeText } = clipboard()
    const reader = prepare(tableSource)
    if (location === 'modal') fireEvent.click(screen.getByRole('button', { name: '展开查看表格' }))
    const scope = location === 'modal' ? screen.getByRole('dialog') : reader.container
    const button = within(scope).getByRole('button', { name: '复制表格' })
    await click(button)
    expect(button).toHaveAttribute('data-copied', 'true')
    const old = pendingWrite()
    write.mockReturnValueOnce(old.promise).mockRejectedValueOnce(new Error('Denied'))
    writeText.mockRejectedValueOnce(new Error('Denied'))
    fireEvent.click(button)
    await click(button)
    expect(button).not.toHaveAttribute('data-copied')
    await act(async () => old.resolve())
    expect(button).not.toHaveAttribute('data-copied')
    if (location === 'modal') expect(within(scope).getByRole('status')).toHaveTextContent(failure)
    else expect(reader.store.getState().toast?.message).toBe(failure)
  })

  it('ignores an old plain-text failure after a newer code copy succeeds', async () => {
    const { writeText } = clipboard(false)
    const old = pendingWrite()
    writeText.mockReturnValueOnce(old.promise)
    const reader = prepare(codeSource('second copy'))
    const button = screen.getByRole('button', { name: '复制' })
    fireEvent.click(button)
    await click(button)
    await act(async () => old.reject(new Error('Denied')))
    expect(button).toHaveAccessibleName('已复制')
    expect(reader.store.getState().toast).toBeNull()
    writeText.mockRejectedValueOnce(new Error('Denied'))
    await click(button)
    expect(button).toHaveAccessibleName('复制')
    expect(reader.store.getState().toast?.message).toBe(failure)
  })

  it('interrupts a delayed fallback on a document change even when the same table DOM is reused', async () => {
    const { write, writeText } = clipboard()
    const old = pendingWrite()
    write.mockReturnValueOnce(old.promise)
    const reader = prepare(tableSource)
    const button = screen.getByRole('button', { name: '复制表格' })
    fireEvent.click(button)
    reader.switchTo(beta)
    expect(screen.getByRole('button', { name: '复制表格' })).toBe(button)
    await act(async () => old.reject(new Error('Denied')))
    expect(writeText).not.toHaveBeenCalled()
    expect(button).not.toHaveAttribute('data-copied')
    expect(reader.store.getState().toast).toBeNull()
  })

  it('handles blocked clipboard and discards pending feedback on document switch and unmount', async () => {
    const { writeText } = clipboard(false)
    const reader = prepare(codeSource(wideLine) + '\n\n' + tableSource)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const tableCopy = screen.getByRole('button', { name: '复制表格' })
    writeText.mockRejectedValueOnce(new Error('Denied'))
    await click(tableCopy)
    expect(reader.store.getState().toast?.message).toBe(failure)
    expect(tableCopy).not.toHaveAttribute('data-copied')
    await click(tableCopy)
    expect(writeText).toHaveBeenLastCalledWith(tableTsv)
    expect(tableCopy).toHaveAttribute('data-copied', 'true')

    const codeCopy = screen.getByRole('button', { name: '复制' })
    await click(codeCopy)
    advance(1000)
    await click(codeCopy)
    advance(1799)
    expect(codeCopy).toHaveAccessibleName('已复制')
    advance(1)
    expect(codeCopy).toHaveAccessibleName('复制')
    await click(tableCopy)
    let finish!: () => void
    writeText.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    fireEvent.click(codeCopy)
    fireEvent.click(screen.getByRole('button', { name: '宽屏查看代码' }))
    writeText.mockRejectedValueOnce(new Error('Denied'))
    await click(screen.getByRole('button', { name: '复制代码' }))
    expect(within(screen.getByRole('dialog')).getByRole('status')).toHaveTextContent(failure)
    reader.switchTo(beta)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(reader.container).not.toHaveAttribute('inert')
    expect(tableCopy).not.toHaveAttribute('data-copied')
    await act(async () => finish())
    expect(codeCopy).toHaveAccessibleName('复制')
    const startTimer = vi.spyOn(window, 'setTimeout')
    const clearTimer = vi.spyOn(window, 'clearTimeout')
    await click(codeCopy)
    const timerIndex = startTimer.mock.calls.findIndex(([, delay]) => delay === 1800)
    expect(timerIndex).toBeGreaterThanOrEqual(0)
    reader.unmount()
    expect(clearTimer).toHaveBeenCalledWith(startTimer.mock.results[timerIndex].value)
  })

  it('excludes interactive controls from non-interactive HTML, rich text and the print snapshot', async () => {
    const text = codeSource(wideLine) + '\n\n' + tableSource
    const html = document.createElement('div')
    for (const content of [renderDocument(text, 'markdown').html, buildExportHtml('Example', text, 'markdown'),
      await buildRichTextHtml(text, 'markdown')]) {
      html.innerHTML = content
      expect(html.querySelector(controls)).toBeNull()
      expect(html.querySelector('table')).not.toBeNull()
      expect(html.querySelector('pre > code')).not.toBeNull()
    }
    const backend = fakeBackend()
    backend.docs.set(alpha, docResponse(alpha, text))
    const readerStore = store = createWorkbenchStore(backend.client)
    await readerStore.getState().bootstrap()
    const { container } = render(<WorkbenchContext.Provider value={readerStore}><App /></WorkbenchContext.Provider>)
    const printed = document.createElement('div')
    const print = vi.spyOn(window, 'print').mockImplementation(() => {
      printed.innerHTML = container.querySelector('.print-only')?.innerHTML ?? ''
      window.dispatchEvent(new Event('afterprint'))
    })
    await act(() => printTab(alpha, readerStore.getState))
    await waitFor(() => expect(print).toHaveBeenCalledOnce())
    expect(printed.querySelector(controls)).toBeNull()
    expect(printed.querySelector('table')).not.toBeNull()
  })
})
