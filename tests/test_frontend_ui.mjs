import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defaultRegistry } from '../app/web/parsers/registry.js'
import { createStore } from '../app/web/core/store.js'
import { createDraftStore } from '../app/web/core/drafts.js'
import { renderDocument } from '../app/web/ui/documentView.js'
import { renderDiff } from '../app/web/ui/dialogs.js'
import { moveOrder, sectionPreferences } from '../app/web/ui/outlinePanel.js'
import { highlightText } from '../app/web/ui/dom.js'
import { commandPalette } from '../app/web/ui/commandPalette.js'
import { editorPane } from '../app/web/ui/editorPane.js'
import { sidebar } from '../app/web/ui/sidebar.js'

const web = new URL('../app/web/', import.meta.url)
const read = path => readFileSync(new URL(path, web), 'utf8')
const modules = readdirSync(web, { recursive: true }).filter(path => path.endsWith('.js'))
const entry = read('index.html')

test('原生 ESM 语法、导入路径和入口依赖图完整', () => {
  const visited = new Set()
  function follow(path) {
    if (visited.has(path.href)) return
    assert.ok(path.href.startsWith(web.href) && statSync(path).isFile())
    visited.add(path.href)
    execFileSync(process.execPath, ['--check', fileURLToPath(path)])
    const source = read(path)
    for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g)) {
      assert.match(match[1], /^\.{1,2}\//)
      follow(new URL(match[1], path))
    }
  }
  follow(new URL('ui/main.js', web))
  assert.deepEqual([...visited].sort(), modules.map(file => new URL(file, web).href).sort())
})

test('入口双 token、静态资源、主题和严格 CSP', () => {
  for (const token of ['kiwear', 'workspace'])
    assert.ok(entry.includes('<meta name="' + token + '-token" content="__TOKEN__">'))
  assert.ok(entry.includes('<title>Folio · 本地知识库</title>'))
  assert.match(entry, /<script type="module" src="\/ui\/main\.js"><\/script>/)
  assert.equal(entry.match(/<script\b/g)?.length, 1)
  assert.doesNotMatch(entry, /<style\b|\s(?:style|on\w+)\s*=/i)
  const resources = [...entry.matchAll(/(?:href|src)="([^"]+)"/g)].map(m => m[1])
  assert.ok(resources.some(s => s.startsWith('data:image/svg+xml,')))
  for (const url of resources.filter(s => !s.startsWith('data:image/svg+xml,'))) {
    assert.match(url, /^\/(?!\/)/)
    assert.ok(statSync(new URL(url.slice(1), web)).isFile())
  }
  for (const name of ['tokens', 'themes', 'layout', 'components', 'prose']) {
    const path = 'styles/' + name + '.css'
    assert.ok(resources.includes('/' + path))
    const style = read(path)
    assert.equal(style.split('{').length, style.split('}').length)
    assert.doesNotMatch(style, /@import|url\(\s*['"]?https?:|#245dc8\b|#fff\b/i)
  }
  const themes = read('styles/themes.css')
  for (const color of ['#F6F4EF', '#FFFEFC', '#B54D35', '#131417', '#1C1E24', '#E07A5F'])
    assert.ok(themes.includes(color))
})

test('UI 无 HTML 注入、内联事件、动态执行或内联样式', () => {
  for (const file of modules.filter(path => path.startsWith('ui/'))) {
    const src = read(file)
    assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|createContextualFragment|\beval\(|new Function\(/i, file)
    assert.doesNotMatch(src, /\.style\b|\.on\w+\s*=|\s(?:style|on[a-z]+)\s*=\s*["']|setAttribute\(\s*['"](?:style|on\w+)['"]/i, file)
  }
})

// No HTML parser or network. Strings remain strings, including malicious input.
class Element extends EventTarget {
  constructor(tag) {
    super()
    this.tag = tag
    this.children = []
    this.attrs = {}
    this.className = ''
    this.value = ''
    this.scrollTop = 0
  }
  setAttribute(name, value) {
    assert.doesNotMatch(name, /^(style|on\w+)$/i)
    this.attrs[name] = String(value)
  }
  append(...nodes) {
    for (const node of nodes) {
      assert.ok(node instanceof Element || ['string', 'number'].includes(typeof node))
      if (node instanceof Element) node.parentElement = this
      this.children.push(node)
    }
  }
  removeAttribute(name) { delete this.attrs[name] }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes) }
  querySelector(selector) { return this.all(selector)[0] }
  showModal() { this.open = true }
  close(value) {
    this.returnValue = value
    this.open = false
    this.dispatchEvent(new Event('close'))
  }
  remove() {
    if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(n => n !== this)
  }
  get classList() {
    return {
      add: name => { this.className += ' ' + name },
      remove: name => { this.className = this.className.split(' ').filter(c => c !== name).join(' ') },
    }
  }
  contains(node) { return node === this || !!node?.parentElement && this.contains(node.parentElement) }
  getBoundingClientRect() { return { bottom: 300 } }
  toggleAttribute(key, enabled) { if (enabled) this.setAttribute(key, ''); else this.removeAttribute(key) }
  focus(options) { document.activeElement = this; this.focusOptions = options }
  click() { this.dispatchEvent(new Event('click')) }
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end }
  set value(value) { this._value = value; this.setSelectionRange(value.length, value.length) }
  get value() { return this._value }
  set textContent(text) { this.replaceChildren(text) }
  get textContent() { return this.children.map(n => n instanceof Element ? n.textContent : n).join('') }
  all(selector) {
    const matches = selector.startsWith('.') ? this.className.split(' ').includes(selector.slice(1)) : this.tag === selector
    return [...matches ? [this] : [], ...this.children.flatMap(n => n instanceof Element ? n.all(selector) : [])]
  }
}
globalThis.document = {
  addEventListener() {},
  querySelectorAll: selector => selector === 'dialog[open]' ? document.body.all('dialog').filter(n => n.open) : [],
  createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag),
  body: new Element('body'),
  querySelector(selector) {
    if (selector === 'dialog[open]') return this.body.all('dialog').find(node => node.open)
    if (selector === 'dialog.palette[open] input')
      return this.body.all('.palette').find(node => node.open)?.querySelector('input')
    return this.body.querySelector(selector)
  },
  getElementById: id => document.body.children.find(node => node.id === id),
  baseURI: 'http://127.0.0.1:18761/',
}
globalThis.location = new URL(document.baseURI)

function enter(field, isComposing = false) {
  const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', isComposing })
  field.dispatchEvent(event)
  return event.defaultPrevented
}

function readingStage(scrollTop = 0) {
  const stage = new Element('div')
  stage.id = 'stage'
  stage.scrollTop = scrollTop
  const reader = new Element('div')
  reader.className = 'reader'
  stage.append(reader)
  document.body.replaceChildren(stage)
  return stage
}

test('⌘K 搜索在 Enter 和点击时先关闭，再异步打开并聚焦命中行', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const result = { docId: 'ops', ext: '.txt', relPath: 'ops-runbook.txt', rootName: '本机',
    matches: [{ lineNumber: 7, line: 'ssh demo' }] }
  for (const keyboard of [true, false]) {
    const mark = new Element('mark')
    mark.className = 'current'
    readingStage().querySelector('.reader').append(mark)
    const calls = []
    const opened = Promise.withResolvers()
    const ctx = {
      state: () => ({}), api: { search: async () => ({ results: [result] }) },
      open(id, hit) { calls.push([panel.open, id, hit]); return opened.promise },
    }
    commandPalette(ctx)
    commandPalette(ctx)
    assert.equal(document.body.all('dialog').length, 1)
    const panel = document.querySelector('dialog')
    const field = panel.querySelector('input')
    field.value = 'ssh'
    field.dispatchEvent(new Event('input'))
    t.mock.timers.runAll()
    await Promise.resolve()
    assert.equal(enter(field, true), false)
    assert.ok(panel.open)
    if (keyboard) assert.ok(enter(field), '阻止 Enter 默认激活原按钮')
    else panel.querySelector('.result').click()
    assert.deepEqual(calls, [[false, 'ops', { query: 'ssh', number: 7, raw: 'ssh demo' }]])
    opened.resolve(true)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(document.activeElement, mark)
    assert.ok(mark.focusOptions.preventScroll)
  }
})

test('⌘K 命令先关面板再打开目标弹窗，底栏键帽按操作分组', async () => {
  for (const keyboard of [true, false]) {
    readingStage()
    let wasOpen
    commandPalette({ state: () => ({ activeDoc: {} }), history() {
      wasOpen = panel.open
      const history = new Element('dialog')
      document.body.append(history)
      history.showModal()
      history.focus()
    } })
    const panel = document.querySelector('dialog')
    const field = panel.querySelector('input')
    field.value = '>历史'
    field.dispatchEvent(new Event('input'))
    if (keyboard) assert.ok(enter(field))
    else panel.querySelector('.result').click()
    assert.equal(wasOpen, false)
    await Promise.resolve()
    assert.equal(document.activeElement, document.querySelector('dialog'))
    const groups = panel.querySelector('footer').children
    assert.deepEqual(groups.map(group => group.textContent), ['↑↓选择', '↵打开', 'Esc关闭'])
    assert.deepEqual(groups.map(group => group.all('kbd').length), [2, 1, 1])
  }
})

test('搜索框隐藏原生清除按钮，快捷键组内外均有间距', () => {
  const css = read('styles/components.css')
  const cancel = css.match(/input\[type="search"\]::-webkit-search-cancel-button\s*\{([^}]+)\}/)?.[1] || ''
  assert.match(cancel, /-webkit-appearance:\s*none/)
  assert.match(cancel, /(?:^|;)\s*appearance:\s*none/)
  for (const selector of ['.palette .modal-foot', '.palette .modal-foot > span']) {
    const rules = css.split(selector + ' {')[1]?.split('}')[0] || ''
    assert.match(rules, /gap:\s*[1-9]\d*px/)
  }
})

test('阅读顶部进入分屏和源码从行 1 开始，重绘不重置用户滚动', async () => {
  const text = '---\ntitle: 测试\na: 1\nb: 2\nc: 3\n---\n# 正文\n' + '段落\n\n'.repeat(80)
  const parse = () => defaultRegistry.get('markdown').parse(text)
  const state = { editorText: text, parsedDoc: parse() }
  assert.equal(state.parsedDoc.outline[0].start, text.indexOf('# 正文'))
  for (const mode of ['split', 'edit']) for (const top of [0, 0.5, 350]) {
    const stage = readingStage(top)
    const pane = editorPane({ state: () => state, spy() {} }, { text }, mode)
    stage.replaceChildren(pane.root)
    pane.root.isConnected = true
    pane.source.focus()
    pane.update(state, true)
    assert.equal(pane.source.selectionStart, 0)
    // mode() can still synchronize to the first heading after mounting.
    const heading = state.parsedDoc.outline[0].start
    pane.source.setSelectionRange(heading, heading)
    pane.source.scrollTop = pane.preview.scrollTop = 100
    await Promise.resolve()
    if (top === 350) {
      assert.equal(pane.source.selectionStart, heading)
      assert.equal(pane.source.scrollTop, 100)
      assert.equal(pane.preview.scrollTop, 100)
      continue
    }
    assert.equal(pane.source.selectionStart, 0)
    assert.equal(pane.source.selectionEnd, 0)
    assert.equal(pane.source.scrollTop, 0)
    assert.equal(pane.preview.scrollTop, 0)
    assert.match(pane.root.querySelector('.position').textContent, /^行 1　列 1/)
    if (mode === 'split') assert.ok(pane.preview.querySelector('.metadata'))
    pane.source.setSelectionRange(55, 55)
    pane.preview.scrollTop = 85
    state.parsedDoc = parse()
    pane.update(state, true)
    assert.equal(pane.source.selectionStart, 55)
    assert.equal(pane.preview.scrollTop, 85)
  }
})

function render(kind, text, query = '') {
  const doc = { name: 'demo.json', text, kind }
  const parsed = defaultRegistry.get(kind).parse(text, doc)
  return renderDocument(doc, parsed, { query })
}

test('旧版 TXT 样本渲染 11 章、明文 KV、URL 和两条完整 SSH 续行', () => {
  const text = [
    '######## 账户 ########', '登录密码: example#1', '地址: https://example.org/', 'https://example.org/doc',
    '## 跳板机', 'ssh \\', '  a.invalid', 'ssh \\', '  b.invalid',
    ...Array.from({ length: 9 }, (_, i) => '# 示例 ' + i + '\n地址: localhost\n端口: 0\n'),
  ].join('\n')
  const view = render('structured-txt', text)
  assert.equal(view.all('.chapter').length, 11)
  assert.equal(view.all('h2').length, 11)
  const fields = view.all('.kv-row')
  assert.ok(fields.length >= 20)
  const password = fields.find(row => row.all('dt')[0].textContent === '登录密码')
  const value = password.all('dd')[0].textContent.trim()
  assert.ok(value.length && text.includes(value))
  assert.ok(view.all('.link-row').length > 0)
  assert.ok(view.all('dd').some(node => node.all('a').length))
  const commands = view.all('.command').filter(node => node.all('code')[0].textContent.startsWith('ssh '))
  assert.equal(commands.length, 2)
  for (const cmd of commands) {
    assert.equal(cmd.all('button').length, 1)
    const rows = cmd.all('.source-row').map(row => row.textContent)
    assert.ok(rows.length > 1 && rows[0].endsWith('\\') && text.includes(rows.join('\n')))
  }
})

test('真实 Markdown 只读渲染 GFM 表格、列表与标题锚点', () => {
  const view = render('markdown', read('../../tests/fixtures/guide.md'))
  assert.ok(view.textContent.includes('Folio · 纸间'))
  assert.ok(view.textContent.includes('⌘\\'))
  assert.equal(view.all('table').length, 1)
  assert.equal(view.all('tr').length, 4)
  assert.equal(view.all('li').length, 5)
  assert.deepEqual(view.all('.section-heading').map(n => n.id), [0, 1, 2, 3, 4].map(i => 'section-' + i))
})

test('元数据、行内格式、任务嵌套、Callout、图片和代码块', () => {
  const text = [
    '---', 'title: 测试', '---', '# **标题**', '', '~~旧~~ *新* `code` ![图](/icon.png)', '',
    '- [x] 项目', '  - [ ] 步骤', '', '> [!TIP]', '> 提示', '', '```js', 'alert(1)', '```',
  ].join('\n')
  const view = render('markdown', text)
  for (const tag of ['.metadata', 'strong', 'em', 'del', '.tip', 'img', '.code-block']) assert.ok(view.all(tag).length)
  assert.deepEqual(view.all('input').map(node => node.checked), [true, false])
  assert.equal(view.all('ul').length, 2)
  assert.equal(view.all('.code-block')[0].all('button').length, 1)
})

test('XSS 在 Markdown、TXT、高亮和 Diff 均为文本，图片不触发第三方请求', () => {
  const html = '<img src=x onerror=alert(1)>'
  const payload = '# ' + html + '\n\n[x](javascript:alert(1)) ![bad](data:text/html,x) [安全](https://example.org) ![外部](https://example.org/x.png)'
  const diff = renderDiff({ hasChanges: true, added: 1, removed: 0,
    hunks: [{ header: '@@ -0 +1 @@', lines: [{ type: 'add', newLine: 1, text: html }] }] })
  for (const view of [render('markdown', payload, 'img'), render('structured-txt', payload, 'img'), diff]) {
    assert.equal(view.all('img').length + view.all('script').length, 0)
    assert.ok(view.textContent.includes(html))
    for (const link of view.all('a')) {
      assert.match(link.attrs.href, /^https:\/\//)
      assert.equal(link.attrs.rel, 'noopener noreferrer')
      assert.equal(link.attrs.target, '_blank')
    }
  }
  assert.equal(highlightText('a [x] b', '[x]')[1].textContent, '[x]')
  assert.equal(diff.all('.add')[0].all('span')[1].textContent, '1')
})

test('代码行号、源码范围与搜索命中', () => {
  const view = render('code', '{\n  "key": 1\n}', 'key')
  const row = view.all('.numbered-line')[1]
  assert.equal(row.attrs['data-line'], '2')
  assert.equal(row.attrs['data-start'], '2')
  assert.equal(row.all('mark')[0].textContent, 'key')
})

test('相对图片复用文档鉴权读取，远端资源只生成链接', async () => {
  const text = '![本机](./images/a%20b.png) ![远端](https://example.org/banner.png)'
  const doc = { docId: 'default:notes/a.md', text }
  const calls = []
  const image = 'data:image/png;base64,iVBORw0KGgo='
  const api = { async readDoc(payload) { calls.push(payload); return { image } } }
  const view = renderDocument(doc, defaultRegistry.get('markdown').parse(text), { api })
  const [img] = view.all('img')
  img.isConnected = true
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [{ docId: doc.docId, imagePath: './images/a b.png' }])
  assert.equal(img.src, image)
  assert.equal(view.all('a')[0].attrs.href, 'https://example.org/banner.png')
})

test('大纲排列移动 Markdown 同级子树，拒绝跨父和无效位置', () => {
  const parser = defaultRegistry.get('markdown')
  const text = '# A\n## B\n### C\n## D\n### E\n# F\n'
  const parsed = parser.parse(text)
  assert.equal(moveOrder(parsed, 2, 4), null)
  assert.equal(moveOrder(parsed, 1, undefined), null)
  const order = moveOrder(parsed, 1, 3)
  assert.deepEqual(order, [0, 3, 4, 1, 2, 5])
  assert.ok(parser.reorderSections(text, order).ok)
})

test('重名章节改名、删除与排序后，星标与原序指向同一内容', () => {
  const outline = (...keys) => keys.map((key, index) => ({ key, index }))
  const before = outline('A|1', 'A|2', 'B|1')
  const prefs = { stars: ['A|2'], originalOrder: ['B|1', 'A|1', 'A|2'] }
  const rename = sectionPreferences(prefs, before, outline('C|1', 'A|1', 'B|1'), { edited: 0 })
  assert.deepEqual(rename.stars, ['A|1'])
  assert.deepEqual(rename.originalOrder, ['B|1', 'C|1', 'A|1'])
  const deleted = sectionPreferences(prefs, before, outline('A|1', 'B|1'), { removed: 0 })
  assert.deepEqual(deleted.stars, ['A|1'])
  assert.deepEqual(deleted.originalOrder, ['B|1', 'A|1'])
  const reordered = sectionPreferences(prefs, before, before, { order: [1, 0, 2] })
  assert.deepEqual(reordered.stars, ['A|1'])
  assert.deepEqual(reordered.originalOrder, ['B|1', 'A|2', 'A|1'])
})

test('草稿处置在成功读取后生效，冲突替换仍带对比版本锁', async () => {
  const data = new Map()
  const drafts = createDraftStore({ getItem: k => data.get(k), removeItem: k => data.delete(k), setItem: (k, v) => data.set(k, v) })
  const doc = { name: 'a.txt', kind: 'structured-txt', docId: 'a', text: '内容', version: 'v1' }
  const api = {
    readDoc: async () => ({ doc }), checkDoc: async () => ({ version: 'v2' }),
    saveDoc: async ({ version }) => { assert.equal(version, 'v2'); throw Object.assign(new Error('又有修改'), { status: 409 }) },
  }
  const { actions, getState } = createStore({ api, drafts })
  await actions.openDoc('a')
  actions.setEditorText('草稿')
  await actions.checkExternalChange()
  assert.equal(await actions.saveDoc({ comparedVersion: 'v2' }), false)
  assert.ok(getState().externalChanged && actions.hasDraft('a'))
  const readDoc = api.readDoc
  api.readDoc = async () => { throw new Error('离线') }
  assert.equal(await actions.openDoc('a', { discardDraft: true }), false)
  assert.ok(actions.hasDraft('a'))
  api.readDoc = readDoc
  assert.ok(await actions.openDoc('a', { discardDraft: true }))
  assert.ok(!actions.hasDraft('a'))
  actions.closeDoc()
  assert.equal(getState().activeDoc, null)
})

function treeFixture() {
  const side = new Element('aside'), notice = new Element('div')
  side.id = 'sidebar'
  notice.id = 'toast'
  document.body.replaceChildren(side, notice)
  const file = (rootId, relPath) => ({ type: 'file', rootId, relPath, name: relPath.split('/').at(-1),
    ext: '.md', docId: rootId + ':' + relPath, kind: 'markdown' })
  const folder = (relPath, children = [], rootId = 'r') =>
    ({ type: 'folder', relPath, rootId, name: relPath.split('/').at(-1), children })
  const root = (id, children, readOnly = false) =>
    ({ type: 'root', id, rootId: id, name: id, exists: true, readOnly, children })
  const tree = [
    root('r', [folder('A', [folder('A/sub'), file('r', 'A/a.md')]), folder('AB', [folder('AB/<img>')])]),
    root('x', [folder('X', [], 'x')]),
    root('ro', [folder('RO', [file('ro', 'RO/b.md')], 'ro')], true),
  ]
  const state = { tree, workspace: { preferences: {}, starredDocs: [] }, navFilter: 'all', treeQuery: '', docTypes: [] }
  const calls = []
  const actions = {
    hasDraft: () => false, setNavFilter() {}, setTreeQuery() {},
    moveDoc: async (...args) => { calls.push(['doc', ...args]); return {} },
    moveFolder: async (...args) => { calls.push(['folder', ...args]); return {} },
    renameFolder: async (...args) => { calls.push(['rename', ...args]); return { folderPath: args[2] } },
    deleteFolder: async (...args) => { calls.push(['delete', ...args]); return { removedCount: { files: 2, folders: 1 } } },
  }
  const api = { inspectFolder: async () => ({ documents: 1, files: 2, folders: 1 }) }
  const ctx = { state: () => state, actions, api }
  sidebar(ctx)(state)
  const head = name => side.all('.branch-head').find(n => n.querySelector('.branch-toggle').attrs.title === name)
  const row = () => side.querySelector('.file-row')
  const menu = node => { node.querySelector('.more').click(); return node.querySelector('.pop').all('button') }
  return { side, head, row, menu, calls, notice, api }
}
const settled = () => new Promise(resolve => setImmediate(resolve))

test('目录菜单、预选子目录、移动下拉框与只读根权限', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { side, head, row, menu, calls } = treeFixture()
  const dialog = () => document.querySelector('dialog[open]')
  const options = () => dialog().all('option').map(o => o.attrs.value)
  const items = menu(head('A'))
  assert.deepEqual(items.map(b => b.textContent), ['在此新建文档', '新建子目录', '重命名', '移动到…', '删除目录'])
  for (const i of [0, 1]) {
    items[i].click()
    assert.deepEqual(dialog().all('select').slice(0, 2).map(n => n.value), ['r', 'A'])
    dialog().close()
  }
  items[3].click()
  assert.deepEqual(options(), ['AB', 'AB/<img>'])
  assert.equal(dialog().all('img').length, 0)
  assert.equal(dialog().attrs['aria-label'], '移动目录')
  dialog().querySelector('.primary').click()
  await settled()
  assert.deepEqual(calls.pop(), ['folder', 'r', 'A', 'AB'])
  const fileItems = menu(row())
  assert.deepEqual(fileItems.map(b => b.textContent), ['收藏文档', '重命名', '移动到…', '移入回收站'])
  fileItems[2].click()
  assert.deepEqual(options(), ['', 'A/sub', 'AB', 'AB/<img>'])
  dialog().close()
  assert.equal(head('RO').querySelector('.more'), undefined)
  assert.deepEqual(menu(side.all('.file-row')[1]).map(b => b.textContent), ['收藏文档'])
  items[2].click()
  assert.equal(dialog().attrs['aria-label'], '重命名目录')
  dialog().querySelector('input').value = '新目录'
  dialog().querySelector('.primary').click()
  await settled()
  assert.deepEqual(calls.pop(), ['rename', 'r', 'A', '新目录'])
})

test('目录删除确认显示附件与空目录，取消保留，确认后调用删除', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { head, menu, calls, api } = treeFixture()
  const remove = menu(head('A')).at(-1)
  remove.click()
  await settled()
  const dialog = document.querySelector('dialog[open]')
  assert.match(dialog.textContent, /r \/ A.*1 个文档、1 个子目录、1 个其他文件.*backups\/trash\/.*草稿/)
  dialog.querySelector('.secondary').click()
  await settled()
  assert.equal(calls.length, 0)
  api.inspectFolder = async () => ({ documents: 0, files: 0, folders: 0 })
  remove.click()
  await settled()
  const empty = document.querySelector('dialog[open]')
  assert.match(empty.textContent, /当前为空目录/)
  empty.querySelector('.destructive').click()
  await settled()
  assert.deepEqual(calls, [['delete', 'r', 'A']])
})

test('原生拖放只接受合法同根目标，放置、取消、展开和顶层移动', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { side, head, row, calls, notice } = treeFixture()
  const dataTransfer = { setData() {} }
  const send = (node, type) => {
    const event = Object.assign(new Event(type, { cancelable: true }), { dataTransfer })
    node.dispatchEvent(event)
    return event.defaultPrevented
  }
  assert.equal(side.all('.file-row')[1].draggable, undefined)
  assert.equal(head('RO').draggable, undefined)
  assert.equal(head('r').draggable, undefined)
  assert.ok(row().draggable && head('A').draggable)
  for (const name of ['A', 'sub', 'r', 'X', 'RO', 'ro']) {
    send(head('A'), 'dragstart')
    assert.equal(send(head(name), 'dragover'), false)
    assert.equal(side.all('.drop-target').length, 0)
    send(head(name), 'drop')
    send(head('A'), 'dragend')
  }
  assert.deepEqual(calls, [])
  head('AB').querySelector('.branch-toggle').click()
  assert.equal(head('<img>'), undefined)
  send(head('A'), 'dragstart')
  assert.equal(side.all('.is-dragging').length, 1)
  assert.ok(send(head('AB'), 'dragover'))
  assert.equal(side.querySelector('.drop-target'), head('AB'))
  send(head('AB'), 'dragleave')
  assert.equal(side.all('.drop-target').length, 0)
  send(head('AB'), 'dragover')
  send(head('AB'), 'drop')
  await settled()
  assert.ok(head('<img>'))
  assert.equal(notice.textContent, '已移动至 AB')
  assert.equal(side.all('.is-dragging').length, 0)
  send(row(), 'dragstart')
  assert.equal(send(head('A'), 'dragover'), false)
  assert.ok(send(head('r'), 'dragover'))
  send(head('r'), 'drop')
  await settled()
  assert.deepEqual(calls, [['folder', 'r', 'A', 'AB'], ['doc', 'r:A/a.md', '']])
  assert.match(read('styles/components.css'), /\.drop-target\s*\{[^}]*dashed/)
})
