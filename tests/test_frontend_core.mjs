import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createApiClient, ApiError } from '../app/web/core/api.js'
import { createDraftStore } from '../app/web/core/drafts.js'
import { createStore } from '../app/web/core/store.js'
import { defaultRegistry, createParserRegistry } from '../app/web/parsers/registry.js'
import { markdownAdapter as md, parseInlines, sanitizeUrl } from '../app/web/parsers/markdownAdapter.js'
import { txtAdapter as txt } from '../app/web/parsers/txtAdapter.js'
import { codeAdapter as code } from '../app/web/parsers/codeAdapter.js'
import { replaceRange, insertSection, appendToSection, deleteRange, reorderBlocks } from '../app/web/parsers/textOps.js'

const titles = parsed => parsed.outline.map(s => s.title)
const types = nodes => nodes.map(node => node.type)
// Keep the legacy parser regression independent of private, mutable workspace files.
const legacyText = [
  '######## 腾讯云 ########', '主账号 demo', '用户名：sample', '登录密码: example#1',
  '管理后台: https://example.org/', '## 跳板机', 'ssh \\', '  a.invalid', 'ssh \\', '  b.invalid',
  ...Array.from({ length: 9 }, (_, i) => '# 示例 ' + i + '\n地址: localhost\n端口: 0\n'),
].join('\n')
const guide = readFileSync(new URL('./fixtures/guide.md', import.meta.url), 'utf8')

test('Registry 独立注册、未知类型回退与纯数据契约', () => {
  const registry = createParserRegistry()
  assert.equal(registry.get('unknown'), code)
  assert.equal(registry.get('structured-txt'), txt)
  registry.register('custom', md)
  assert.equal(registry.get('custom'), md)
  assert.equal(defaultRegistry.get('custom'), code)
  assert.throws(() => registry.register('bad', {}))
  for (const adapter of [md, txt, code]) {
    const parsed = adapter.parse('# A\nhello 🌏')
    assert.deepEqual(JSON.parse(JSON.stringify(parsed)), parsed)
    assert.equal(parsed.kind, adapter.kind)
    assert.equal(parsed.stats.lines, 2)
    assert.equal(parsed.stats.chars, 12)
    assert.equal(parsed.stats.sections, parsed.outline.length)
    assert.equal(parsed.stats.readingMinutes, 1)
    assert.equal(parsed.capabilities.supportsSections, adapter !== code)
    assert.equal(parsed.capabilities.supportsReorder, adapter !== code)
    assert.deepEqual(adapter.parse('').outline, [])
  }
})

test('旧版 TXT 样本 11 章、明文键值、双 SSH 续行、逆序恢复', () => {
  const text = legacyText
  const { outline, blocks } = txt.parse(text)
  assert.equal(outline.length, 11)
  assert.ok(outline.map(s => s.raw).join('') === text)
  for (const section of outline) {
    assert.ok(text.slice(section.start, section.end) === section.raw)
    assert.ok(section.raw.slice(section.offset) === section.content)
  }
  const jump = outline.find(s => s.title.includes('跳板机'))
  const ssh = blocks.filter(b => b.sectionIndex === jump.index && b.type === 'command' && b.raw.startsWith('ssh '))
  assert.equal(ssh.length, 2)
  for (const block of ssh) {
    assert.ok(/\\\r?\n\s+\S/.test(block.copyText))
    assert.ok(block.copyText === text.slice(block.start, block.end).trim())
  }
  const cloud = outline.find(s => s.title.includes('腾讯云'))
  const items = blocks.find(b => b.sectionIndex === cloud.index && b.type === 'kv-group').items
  for (const key of ['主账号', '用户名', '登录密码', '管理后台']) {
    const item = items.find(row => row.key === key)
    assert.ok(item?.value && text.slice(item.start, item.end).includes(item.value))
    assert.ok(item.raw.slice(key.length).replace(/^\s*[:：]?\s*/, '').startsWith(item.value))
  }
  const reversed = txt.reorderSections(text, outline.map(s => s.index).reverse())
  assert.ok(reversed.ok && reversed.text !== text)
  const restored = txt.restoreOrder(reversed.text, outline.map(s => s.key))
  assert.ok(restored.ok && restored.text === text)
})

test('Markdown 样例只读大纲、表格、列表与原序', () => {
  const text = guide
  const parsed = md.parse(text)
  assert.deepEqual(titles(parsed), ['Folio · 纸间', '排列章节', '查找和编辑', '删除内容', '草稿和恢复'])
  assert.equal(parsed.blocks.find(b => b.type === 'table').rows.length, 3)
  assert.equal(parsed.blocks.find(b => b.type === 'list').items.length, 5)
  const moved = md.reorderSections(text, [4, 3, 2, 1])
  assert.ok(moved.ok)
  assert.equal(md.reorderSections(moved.text, [4, 3, 2, 1]).text, text)
})

test('TXT 标题方言、纯装饰与围栏', () => {
  const text = '# C#\n## C++\n######## 标题\n########无空格\n# ----- vpn -----\n##### 末尾 #####\n# ----\n######\n~~~md\n# fake\n~~~'
  const p = txt.parse(text)
  assert.deepEqual(titles(p), ['C#', 'C++', '标题', '无空格', 'vpn', '末尾'])
  assert.equal(p.outline[1].level, 2)
  assert.deepEqual(types(p.blocks), ['code'])
  assert.equal(p.blocks[0].code, '# fake')
  assert.deepEqual(txt.parse('# A\n# A').outline.map(s => s.key), ['A|1', 'A|2'])
})

test('TXT 命令、KV、链接、时间、段落与 divider 边界', () => {
  const text = [
    '# 示例', '-----', '账号： me', '密码: ab#c', '地址: https://example.org/x#top # 首页', '端口: 22',
    '区域：广州', '######', 'https://example.org # 说明', 'http://localhost:123/', '12:30:00', '正文', '',
    '下一段', '$ ssh -i "a # b" \\', '  -L 123:host:22 user@host # 连接', '---',
  ].join('\r\n')
  const { blocks } = txt.parse(text)
  assert.deepEqual(types(blocks), ['kv-group', 'divider', 'link', 'link', 'line-group', 'line-group', 'command'])
  assert.deepEqual(blocks[0].items.map(row => row.value), ['me', 'ab#c', 'https://example.org/x#top', '22', '广州'])
  assert.equal(blocks[0].items[2].url, 'https://example.org/x#top')
  assert.equal(blocks[0].items[2].comment, '首页')
  assert.equal(blocks[2].comment, '说明')
  assert.equal(blocks[4].lines.length, 2)
  assert.equal(blocks[6].comment, '连接')
  assert.equal(blocks[6].copyText, 'ssh -i "a # b" \\\r\n  -L 123:host:22 user@host')
  for (const line of [...blocks[0].items, blocks[2], ...blocks[4].lines]) {
    assert.equal(text.slice(line.start, line.end), line.raw + '\r\n')
  }
  assert.equal(txt.parse('地址: javascript:alert(1)').blocks[0].items[0].url, null)
})

test('TXT 命令前缀和无标题正文', () => {
  const commands = 'ssh git curl kubectl adb scrcpy docker npm pnpm yarn brew python python3 scp rsync chmod launchctl /Users/me /opt/bin'.split(' ')
  const p = txt.parse(commands.map(c => c + ' x').join('\n'))
  assert.ok(p.blocks.every(b => b.type === 'command'))
  assert.equal(p.blocks.length, commands.length)
  const text = '无标题\n原文'
  const [section] = txt.parse(text).outline
  assert.equal(section.offset, 0)
  assert.equal(section.content, text)
  assert.equal(txt.reorderSections(text, [0]).text, text)
  assert.equal(txt.reorderSections('前言\n# A\n内容', [1, 0]).text, '# A\n内容\n# 未分类\n前言')
})

test('文本范围、追加、插入、删行和整章删除保留 CRLF', () => {
  const text = '# A\r\n第一行\r\n第二行\r\n# B\r\n末尾'
  const { outline: [first, second], blocks } = txt.parse(text)
  const line = blocks[0].lines[0]
  assert.equal(deleteRange(text, line.start, line.end), '# A\r\n第二行\r\n# B\r\n末尾')
  assert.equal(deleteRange(text, first.start, first.end), second.raw)
  assert.equal(replaceRange(text, first.start, first.end, '# 新\r\n'), '# 新\r\n' + second.raw)
  assert.equal(appendToSection(text, first, '追加'), first.raw + '追加\r\n' + second.raw)
  assert.equal(appendToSection(text, second, '尾'), text + '\r\n尾')
  assert.equal(insertSection(text, '下章', '内容', '##'), text + '\r\n\r\n## 下章\r\n内容')
  assert.throws(() => replaceRange(text, -1, 2, ''))
  assert.throws(() => appendToSection('changed', first, 'new'))
})

test('重排校验拒绝非法排列、旧切片、解析漂移和未闭合围栏', () => {
  const text = '# A\n# B\n', { outline } = txt.parse(text)
  for (const order of [[0], [1, 1], [-1, 0], [0, 2], ['0', 1]]) {
    const result = txt.reorderSections(text, order)
    assert.ok(!result.ok && result.error && !result.text)
  }
  assert.equal(reorderBlocks('# C\n# B\n', outline, [1, 0], txt.parse).ok, false)
  assert.equal(reorderBlocks(text, outline, [1, 0], () => outline).ok, false)
  assert.equal(reorderBlocks(text, outline, [1, 0], () => { throw Error() }).ok, false)
  for (const adapter of [md, txt]) {
    assert.equal(adapter.reorderSections(text + '```\nunfinished', [1, 0]).ok, false)
    for (const end of ['', '\n', '\r\n']) {
      const src = '\ufeff\r\n# A\r\nx\r\n# B\ny\n# C\r\nz' + end
      const moved = adapter.reorderSections(src, [2, 0, 1])
      assert.ok(moved.ok)
      assert.equal(adapter.reorderSections(moved.text, [1, 2, 0]).text, src)
    }
  }
})

test('重排逆操作保留多空行和无末尾换行', () => {
  for (const adapter of [md, txt]) {
    const text = '# A\r\nx\r\n\r\n# B\n\n\n# C\nz'
    for (const order of [[1, 0, 2], [2, 0, 1], [2, 1, 0], [1, 2, 0]]) {
      const moved = adapter.reorderSections(text, order)
      const inverse = order.map((_, i) => order.indexOf(i))
      assert.ok(moved.ok)
      assert.equal(adapter.reorderSections(moved.text, inverse).text, text)
    }
  }
})

test('Markdown 顶部元信息、ATX 1–6、Setext 与分隔线', () => {
  const text = '---\ntitle: 笔记\nurl: https://example.org\n---\n# C#\n## C++\n### III ###\n#### IV\n##### V\n###### VI\n---\nFoo\n===\nBar\n---\n'
  const p = md.parse(text)
  assert.deepEqual(p.frontmatter, [{ key: 'title', value: '笔记' }, { key: 'url', value: 'https://example.org' }])
  assert.deepEqual(titles(p), ['C#', 'C++', 'III', 'IV', 'V', 'VI', 'Foo', 'Bar'])
  assert.deepEqual(p.outline.map(s => s.level), [1, 2, 3, 4, 5, 6, 1, 2])
  assert.equal(p.blocks[6].type, 'hr')
  for (const block of p.blocks.filter(b => b.type === 'heading')) {
    const section = p.outline[block.sectionIndex]
    assert.equal(block.id, section.id)
    assert.equal(block.start, section.start)
    assert.equal(block.end, section.start + section.offset)
  }
  assert.equal(md.parse('# A\n---\na: b\n---').frontmatter, null)
  assert.equal(md.parse('---\nno closing').blocks[0].type, 'hr')
})

test('Markdown 围栏字符、长度、未闭合文末与缩进代码', () => {
  const p = md.parse('~~~md\n# fake\n~~~\n````js info\n```\n~~~\n`````\n    code\n```\n# hidden')
  assert.deepEqual(titles(p), [])
  assert.deepEqual(p.blocks.map(b => [b.lang, b.code]), [['md', '# fake'], ['js', '```\n~~~'], ['', 'code'], ['', '# hidden']])
})

test('Markdown GFM 表格、嵌套任务、引用与 Callout', () => {
  const p = md.parse('| **名** | 中 | 右 |\n|:---|:-:|---:|\n| a\\|b | `c` | [x](/p) |\n\n3. [x] 好\n   - [ ] 子项\n     - 孙项\n4. 尾\n\n> 引用\n> > 嵌套')
  assert.deepEqual(types(p.blocks), ['table', 'list', 'blockquote'])
  const [table, list, quote] = p.blocks
  assert.deepEqual(table.alignments, ['left', 'center', 'right'])
  assert.equal(table.headers[0][0].type, 'strong')
  assert.equal(table.rows[0][0][0].text, 'a|b')
  assert.equal(table.rows[0][1][0].code, 'c')
  assert.equal(table.rows[0][2][0].url, '/p')
  assert.ok(list.ordered && list.start === 3)
  assert.deepEqual(list.items.map(item => item.checked), [true, null])
  const child = list.items[0].children[0].items[0]
  assert.equal(child.checked, false)
  assert.equal(child.children[0].items[0].inlines[0].text, '孙项')
  assert.deepEqual(types(quote.blocks), ['paragraph', 'blockquote'])
  for (const name of ['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION']) {
    const [callout] = md.parse('> [!' + name + '] 标题\n> **内容**').blocks
    assert.equal(callout.type, 'callout')
    assert.equal(callout.variant, name.toLowerCase())
    assert.equal(callout.title, '标题')
    assert.equal(callout.blocks[0].inlines[0].type, 'strong')
  }
})

test('Markdown 行内格式、链接、图片、自动 URL', () => {
  const nodes = parseInlines('``a`b`` **粗** __粗__ *斜* _斜_ ***三*** ~~删除~~ [**标签**](a(b).md "题") ![图](../a.png) https://x.org/a(b).')
    .filter(n => n.type !== 'text')
  assert.deepEqual(types(nodes), ['code', 'strong', 'strong', 'em', 'em', 'em', 'del', 'link', 'image', 'link'])
  assert.equal(nodes[0].code, 'a`b')
  assert.equal(nodes[5].inlines[0].type, 'strong')
  assert.equal(nodes[7].inlines[0].type, 'strong')
  assert.equal(nodes[7].title, '题')
  assert.equal(nodes[8].alt, '图')
  assert.equal(nodes[9].url, 'https://x.org/a(b)')
  assert.equal(parseInlines('a_b_c').some(n => n.type === 'em'), false)
})

test('XSS 协议、空白与控制字符降级为文本', () => {
  for (const value of ['javascript:alert(1)', '  JaVaScRiPt:alert(1)', 'vbscript:x', 'data:text/html,boom',
    'java\nscript:x', 'java\u0000script:x', 'ja\tvascript:x', 'j\u200bavascript:x', 'javascript :x',
    '//other.host', '/\\host', 'file:///tmp/file', 'ftp://example.org', 'https://']) {
    assert.equal(sanitizeUrl(value), null)
    for (const tag of ['[x]', '![x]']) {
      const source = tag + '(' + value + ')'
      assert.deepEqual(parseInlines(source), [{ type: 'text', text: source }])
    }
  }
  for (const url of ['http://localhost', 'https://x.org', 'mailto:a@b.org', '#foo', '/notes', '../a', 'a/b?x=1'])
    assert.equal(sanitizeUrl(url), url)
  assert.deepEqual(parseInlines('<img src=x onerror=alert(1)>'), [{ type: 'text', text: '<img src=x onerror=alert(1)>' }])
})

test('Markdown 同级子树移动、跨父拒绝、固定前言', () => {
  const prefix = '---\nx: 1\n---\n开头\n\n'
  const text = prefix + '# A\n## B\n### C\n#### D\n## E\n### F\n# G\n'
  const out = md.reorderSections(text, [4, 1])
  assert.ok(out.ok && out.text.startsWith(prefix))
  assert.deepEqual(titles(md.parse(out.text)), ['A', 'E', 'F', 'B', 'C', 'D', 'G'])
  assert.equal(md.reorderSections(text, [0, 4, 5, 1, 2, 3, 6]).text, out.text)
  assert.equal(md.reorderSections(text, [0, 4, 2, 3, 1, 5, 6]).ok, false)
  assert.equal(md.reorderSections(text, [5, 2]).ok, false)
  assert.equal(md.reorderSections(text, [6, 0]).text, prefix + '# G\n# A\n## B\n### C\n#### D\n## E\n### F\n')
})

test('代码配置 JSON、YAML、INI、TOML、Shell 轻量大纲与行号', () => {
  for (const [ext, src, expected] of [
    ['.json', '{"a":{"nested":true},\n"b":[{"c":1}],"a":"}"}', ['a', 'b', 'a']],
    ['.yaml', 'name: hi\n  nested: v\nlist:\n  - v', ['name', 'list']],
    ['test.yml', 'x:\n  y: z', ['x']],
    ['.ini', '[main]\na=b\n[more]', ['main', 'more']],
    ['.toml', '[app.server]\n[[products]]', ['app.server', 'products']],
    ['.sh', 'foo() {\n}\nfunction bar {\n}', ['foo', 'bar']],
    ['.csv', 'x,y\n1,2', []], ['.log', 'INFO 12:00', []],
  ]) {
    const parsed = code.parse(src, { ext })
    assert.deepEqual(titles(parsed), expected)
    const [block] = parsed.blocks
    assert.equal(block.type, 'code-document')
    assert.equal(block.code, src)
    assert.equal(block.lines.at(-1).number, src.split('\n').length)
    for (const entry of parsed.outline) assert.ok(block.lines[entry.line - 1].raw.includes(entry.title))
  }
})

test('API 全部 POST 路径、请求体、token 和 signal', async () => {
  const calls = []
  const api = createApiClient({
    getToken: () => 'token', baseUrl: 'http://localhost:1234/',
    fetchImpl: async (url, init) => {
      calls.push([url, init])
      return Response.json({ result: 123 })
    },
  })
  const { signal } = new AbortController()
  const doc = { docId: 'root:a' }, root = { rootId: 'root' }
  const cases = [
    ['bootstrap', 'bootstrap'], ['getTree', 'tree'],
    ['addRoot', 'roots/add', { path: '/notes', readOnly: true }], ['removeRoot', 'roots/remove', root, 'root'],
    ['readDoc', 'doc/read', doc, doc.docId], ['checkDoc', 'doc/check', doc, doc.docId],
    ['saveDoc', 'doc/save', { ...doc, version: '1', text: '', confirmEmpty: true }],
    ['createDoc', 'doc/create', { ...root, name: 'a.md', folderPath: 'sub', content: 'a' }],
    ['createFolder', 'doc/folder', { ...root, name: 'b', parentPath: 'sub' }],
    ['renameDoc', 'doc/rename', { ...doc, newName: 'b.md' }],
    ['moveDoc', 'doc/move', { ...doc, targetFolder: '' }, [doc.docId, '']],
    ['renameFolder', 'folder/rename', { ...root, folderPath: 'A', newName: 'B' }, ['root', 'A', 'B']],
    ['moveFolder', 'folder/move', { ...root, folderPath: 'A', targetFolder: 'B' }, ['root', 'A', 'B']],
    ['inspectFolder', 'folder/inspect', { ...root, folderPath: 'A' }, ['root', 'A']],
    ['deleteFolder', 'folder/delete', { ...root, folderPath: 'A' }, ['root', 'A']],
    ['deleteDoc', 'doc/delete', { ...doc, version: '2' }], ['getHistory', 'doc/history', doc, doc.docId],
    ['previewSnapshot', 'doc/preview', { ...doc, snapshotId: 'snap' }],
    ['diffText', 'doc/diff', { ...doc, draftText: 'draft' }],
    ['restoreSnapshot', 'doc/restore', { ...doc, snapshotId: 'snap', version: '3' }],
    ['search', 'search', { query: 'foo', kind: 'code' }],
    ['updatePrefs', 'prefs/update', { ...doc, docPrefs: { stars: [] } }],
  ]
  assert.equal(Object.keys(api).length, cases.length)
  for (const [method, route, payload, input = payload] of cases) {
    const args = [...(Array.isArray(input) ? input : input ? [input] : []), { signal }]
    assert.deepEqual(await api[method](...args), { result: 123 })
    const [url, init] = calls.pop()
    assert.equal(url, 'http://localhost:1234/api/v1/' + route)
    assert.equal(init.method, 'POST')
    assert.equal(init.signal, signal)
    assert.deepEqual(init.headers, { 'X-Workspace-Token': 'token', 'Content-Type': 'application/json' })
    assert.deepEqual(JSON.parse(init.body), payload ?? {})
  }
})

test('API 403、409、非 JSON、网络异常与取消分流', async () => {
  const read = fetchImpl => createApiClient({ fetchImpl }).readDoc('a')
  await assert.rejects(read(async () => new Response('denied', { status: 403 })),
    { name: 'ApiError', status: 403, message: '服务已重启，请刷新页面' })
  await assert.rejects(read(async () => Response.json({
    error: '版本变化', code: 'CONFLICT', details: { currentVersion: '2' },
  }, { status: 409 })), { status: 409, code: 'CONFLICT', details: { currentVersion: '2' } })
  await assert.rejects(read(async () => new Response('invalid')), { code: 'INVALID_JSON' })
  await assert.rejects(read(async () => { throw new TypeError() }),
    { status: 0, message: '无法连接本地服务，请检查服务是否正在运行' })
  const controller = new AbortController()
  const api = createApiClient({ fetchImpl: async () => Response.json({}) })
  const pending = api.bootstrap({ signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
})

class Storage extends Map {
  get length() { return this.size }
  key(i) { return [...this.keys()][i] }
  getItem(k) { return this.get(k) ?? null }
  setItem(k, v) { this.set(k, v) }
  removeItem(k) { this.delete(k) }
}

test('草稿隔离、损坏清理、配额与禁用存储', () => {
  const storage = new Storage([['other', '1'], ['kb.draft.v2.bad', '{'], ['kb.draft.v2.fake', '{"docId":"a"}']])
  const drafts = createDraftStore(storage)
  const draft = { baseVersion: 'v', text: 'full text', label: 'test', updatedAt: 10 }
  assert.ok(drafts.set('a', draft).ok)
  assert.ok(drafts.set('b', { ...draft, text: '', updatedAt: 20 }).ok)
  assert.deepEqual(drafts.get('a'), { ...draft, docId: 'a' })
  assert.deepEqual(drafts.list().map(d => d.docId), ['b', 'a'])
  assert.equal(storage.length, 3)
  drafts.remove('a')
  assert.ok(!drafts.hasDraft('a') && drafts.hasDraft('b'))
  storage.setItem = () => { throw new DOMException('full', 'QuotaExceededError') }
  assert.deepEqual(drafts.set('c', draft), { ok: false, reason: 'quota' })
  const disabled = createDraftStore(null)
  assert.deepEqual(disabled.list(), [])
  assert.equal(disabled.get('a'), null)
  assert.equal(disabled.set('b', draft).ok, false)
})

const documentFor = (docId, text = '# ' + docId, version = 'v1') =>
  ({ docId, text, version, name: docId + '.md', kind: 'markdown' })

function setup(overrides = {}) {
  const drafts = createDraftStore(new Storage())
  const api = {
    readDoc: async id => ({ doc: documentFor(id) }),
    saveDoc: async ({ docId, text }) => ({ doc: documentFor(docId, text, 'v2') }),
    ...overrides,
  }
  return { ...createStore({ api, drafts, parserRegistry: defaultRegistry }), drafts }
}

test('Store 初始化、订阅、切换、草稿恢复与保存清理', async () => {
  const { actions, dispatch, getState, subscribe, drafts } = setup({
    bootstrap: async () => ({ workspace: { roots: [{ id: 'root' }] }, tree: ['a'], docTypes: ['markdown'], defaultDocId: 'a' }),
  })
  const observed = []
  const unsubscribe = subscribe(state => observed.push(state))
  assert.ok(await dispatch('bootstrap'))
  assert.ok(getState().ready && observed.some(s => s.loadingDoc))
  assert.equal(getState().activeDocId, 'a')
  assert.deepEqual(getState().workspace.roots, [{ id: 'root' }])
  actions.setNavFilter('starred')
  actions.setViewMode('split')
  actions.setTreeQuery('foo')
  assert.equal(getState().navFilter, 'starred')
  assert.equal(getState().viewMode, 'split')
  assert.equal(getState().treeQuery, 'foo')
  unsubscribe()
  const count = observed.length
  actions.setEditorText('# edit')
  assert.equal(getState().syncState, 'dirty')
  assert.equal(drafts.get('a').baseVersion, 'v1')
  assert.deepEqual(titles(getState().parsedDoc), ['edit'])
  await actions.openDoc('b')
  actions.setEditorText('other')
  await actions.openDoc('a')
  assert.equal(getState().editorText, '# edit')
  assert.ok(await actions.saveDoc())
  assert.ok(!drafts.hasDraft('a') && drafts.hasDraft('b'))
  assert.equal(getState().activeDoc.version, 'v2')
  assert.equal(getState().syncState, 'synced')
  assert.equal(observed.length, count)
})

test('Store A→B 取消且忽略迟到成功和失败', async () => {
  for (const reject of [false, true]) {
    const late = Promise.withResolvers()
    let firstSignal
    const { actions, getState } = setup({ readDoc(id, { signal }) {
      if (id === 'a') { firstSignal = signal; return late.promise }
      return { doc: documentFor(id) }
    } })
    const first = actions.openDoc('a')
    const second = actions.openDoc('b')
    assert.ok(firstSignal.aborted)
    assert.ok(await second)
    if (reject) late.reject(Error('stale'))
    else late.resolve({ doc: documentFor('a') })
    assert.equal(await first, false)
    assert.equal(getState().activeDocId, 'b')
    assert.equal(getState().editorText, '# b')
    assert.equal(getState().loadingDoc, false)
    assert.equal(getState().toast, null)
  }
})

test('Store 外部变更、旧草稿及 409 保留原版本与正文', async () => {
  let diskVersion = 'v1', sent
  const { actions, getState, drafts } = setup({
    readDoc: async id => ({ doc: documentFor(id, '# disk', diskVersion) }),
    checkDoc: async () => ({ version: diskVersion }),
    saveDoc: async body => {
      sent = body
      throw new ApiError('冲突', 409, 'CONFLICT', { currentVersion: diskVersion })
    },
  })
  await actions.openDoc('a')
  actions.setEditorText('draft')
  assert.equal(await actions.checkExternalChange(), false)
  diskVersion = 'v2'
  assert.ok(await actions.checkExternalChange())
  assert.equal(getState().editorText, 'draft')
  assert.equal(getState().syncState, 'changed')
  await actions.openDoc('a')
  assert.ok(getState().externalChanged)
  actions.setEditorText('updated')
  assert.equal(await actions.saveDoc(), false)
  assert.equal(sent.version, 'v1')
  assert.equal(getState().conflict.currentVersion, 'v2')
  assert.equal(getState().editorText, 'updated')
  assert.equal(drafts.get('a').baseVersion, 'v1')
  assert.ok(getState().dirty && !getState().busy)
})

test('Store 保存中继续编辑、忽略旧检查', async () => {
  const pending = Promise.withResolvers(), check = Promise.withResolvers()
  const { actions, getState, drafts } = setup({ saveDoc: () => pending.promise, checkDoc: () => check.promise })
  await actions.openDoc('a')
  const stale = actions.checkExternalChange()
  actions.setEditorText('sent')
  const write = actions.saveDoc()
  assert.equal(getState().syncState, 'saving')
  actions.setEditorText('newer')
  pending.resolve({ doc: documentFor('a', 'sent', 'v2') })
  assert.ok(await write)
  check.resolve({ version: 'old' })
  await stale
  assert.equal(getState().editorText, 'newer')
  assert.equal(getState().syncState, 'dirty')
  assert.equal(drafts.get('a').baseVersion, 'v2')
  actions.setEditorText('sent')
  assert.ok(!drafts.hasDraft('a'))
})

test('Store 跨文档延迟保存只清理来源草稿', async () => {
  const pending = Promise.withResolvers()
  const { actions, getState, drafts } = setup({ saveDoc: () => pending.promise })
  await actions.openDoc('a')
  actions.setEditorText('A!')
  const write = actions.saveDoc()
  await actions.openDoc('b')
  actions.setEditorText('B!')
  pending.resolve({ doc: documentFor('a', 'A!', 'v2') })
  await write
  assert.equal(getState().editorText, 'B!')
  assert.ok(!drafts.hasDraft('a') && drafts.hasDraft('b'))
})

test('Store 收藏、偏好顺序和失败后继续提交', async () => {
  const first = Promise.withResolvers()
  const sent = []
  const { actions, getState } = setup({ updatePrefs: patch => {
    sent.push(patch)
    if (sent.length === 1) return first.promise
    if (sent.length === 2) throw Error('failed')
    return { workspace: { starredDocs: ['stale'] } }
  } })
  await actions.openDoc('a')
  actions.toggleStarDoc()
  actions.toggleStarSection('A|1')
  actions.toggleStarDoc()
  const last = actions.updatePrefs({ preferences: { theme: 'dark' } })
  await Promise.resolve()
  assert.equal(sent.length, 1)
  first.resolve({ workspace: {} })
  await last
  assert.deepEqual(sent, [
    { preferences: { lastDocId: 'a' }, recentDocs: ['a'] },
    { starredDocs: ['a'] }, { docId: 'a', docPrefs: { stars: ['A|1'] } },
    { starredDocs: [] }, { preferences: { theme: 'dark' } },
  ])
  assert.deepEqual(getState().workspace.starredDocs, [])
  assert.deepEqual(getState().workspace.docPrefs.a.stars, ['A|1'])
  assert.equal(getState().workspace.preferences.theme, 'dark')
  assert.match(getState().toast, /failed/)
})

test('性能 2000 行 Markdown 与 TXT 各低于 100 ms', t => {
  for (const [adapter, sample] of [
    [md, '# 标题\n**粗** 和 [链接](https://example.org)\n- [x] 任务\n\n'],
    [txt, '# 标题\n地址: https://example.org\n账号: foo\nssh user@host # example\n'],
  ]) {
    const source = sample.repeat(500)
    const start = performance.now()
    const parsed = adapter.parse(source)
    const elapsed = performance.now() - start
    t.diagnostic(adapter.kind + ' ' + elapsed.toFixed(2) + ' ms')
    assert.equal(parsed.stats.lines, 2000)
    assert.equal(parsed.outline.length, 500)
    assert.ok(elapsed < 100)
  }
})

test('ReDoS 长未配对标记和深层嵌套有界', () => {
  const start = performance.now()
  for (const text of ['['.repeat(40000), '*'.repeat(30000), '> '.repeat(3000) + 'end',
    '`'.repeat(30000), 'a_'.repeat(20000), '# '.repeat(20000),
    '# A' + ' '.repeat(40000) + 'x', 'https://example.org/' + '.'.repeat(40000) + 'x']) {
    assert.doesNotThrow(() => JSON.stringify(md.parse(text)))
    assert.doesNotThrow(() => JSON.stringify(txt.parse(text)))
  }
  assert.ok(performance.now() - start < 1000)
})

test('Store 全局偏好防抖，文档更新前按序刷出', async () => {
  const sent = []
  const { actions, getState } = setup({ updatePrefs: async body => sent.push(body) })
  const one = actions.updatePrefs({ preferences: { sidebarWidth: 240, fontSize: 'md' } })
  const two = actions.updatePrefs({ preferences: { sidebarWidth: 280 } })
  assert.equal(getState().workspace.preferences.sidebarWidth, 280)
  assert.equal(sent.length, 0)
  await Promise.all([one, two, actions.toggleStarDoc('b')])
  assert.deepEqual(sent, [
    { preferences: { sidebarWidth: 280, fontSize: 'md' } }, { starredDocs: ['b'] },
  ])
})

test('Store 配额耗尽后切换文档仍保留内存草稿', async () => {
  const { drafts, actions, getState } = setup()
  drafts.set = () => ({ ok: false, reason: 'quota' })
  await actions.openDoc('a')
  actions.setEditorText('keep')
  assert.match(getState().toast, /存储空间不足/)
  await actions.openDoc('b')
  await actions.openDoc('a')
  assert.equal(getState().editorText, 'keep')
  assert.ok(await actions.saveDoc())
  assert.ok(!getState().dirty)
})

test('Store 写入时撤销编辑再切换不丢草稿', async () => {
  const pending = Promise.withResolvers()
  const { actions, drafts } = setup({ saveDoc: () => pending.promise })
  await actions.openDoc('a')
  actions.setEditorText('new')
  const write = actions.saveDoc()
  actions.setEditorText('# a')
  await actions.openDoc('b')
  pending.resolve({ doc: documentFor('a', 'new', 'v2') })
  await write
  assert.equal(drafts.get('a').text, '# a')
  assert.equal(drafts.get('a').baseVersion, 'v2')
})

test('Markdown 强调包裹 URL、引用式链接和图片的安全边界', () => {
  const source = [
    '**https://example.org** [资料][ID] ![图][] [坏][deny]',
    '', '```md', '[ID]: https://wrong.example.org', '```', '',
    '[id]: /docs "本机"', '[图]: images/logo.png', '[deny]: javascript:alert(1)',
  ].join('\n')
  const { blocks } = md.parse(source)
  const nodes = blocks[0].inlines.filter(n => n.type !== 'text')
  assert.deepEqual(types(nodes), ['strong', 'link', 'image'])
  assert.equal(nodes[0].inlines[0].url, 'https://example.org')
  assert.equal(nodes[1].url, '/docs')
  assert.equal(nodes[1].title, '本机')
  assert.equal(nodes[2].url, 'images/logo.png')
  assert.equal(blocks[1].code, '[ID]: https://wrong.example.org')
})

test('TXT 样本和使用说明 137 种单章移动逐一逆向还原', () => {
  let checked = 0
  for (const [adapter, text, first] of [[txt, legacyText, 0], [md, guide, 1]]) {
    const name = adapter.kind
    const indices = adapter.parse(text).outline.map(s => s.index)
    const movable = indices.slice(first)
    for (const from of movable) {
      for (const to of movable) {
        const order = [...indices]
        order.splice(to, 0, ...order.splice(from, 1))
        const moved = adapter.reorderSections(text, order)
        assert.ok(moved.ok, name + ' ' + from + ' → ' + to)
        const inverse = indices.map(i => order.indexOf(i))
        const restored = adapter.reorderSections(moved.text, inverse)
        assert.ok(restored.ok && restored.text === text, name + ' 恢复原文失败')
        checked++
      }
    }
  }
  assert.equal(checked, 137)
})

test('草稿安全迁移、批量移除和空间不足时保留原稿', () => {
  const storage = new Storage()
  const drafts = createDraftStore(storage)
  const draft = { baseVersion: 'old', text: '未保存', updatedAt: 8, label: '笔记' }
  drafts.set('r:a.md', draft)
  drafts.set('r:b.md', { ...draft, text: '其他' })
  assert.equal(drafts.move('r:a.md', 'r:b.md').reason, 'conflict')
  assert.ok(drafts.move('r:a.md', 'r:X/a.md').ok)
  assert.deepEqual(drafts.get('r:X/a.md'), { ...draft, docId: 'r:X/a.md' })
  assert.equal(drafts.get('r:a.md'), null)
  storage.setItem = () => { throw new DOMException('full', 'QuotaExceededError') }
  assert.equal(drafts.move('r:X/a.md', 'r:a.md').reason, 'quota')
  assert.equal(drafts.get('r:X/a.md').text, draft.text)
  assert.ok(drafts.removeMany(['r:X/a.md', 'r:b.md']).ok)
  assert.equal(storage.size, 0)
})

test('文件及祖先目录改名移动同步草稿、编辑模式、原版本和偏好，删除后回退', async () => {
  const starts = 'r:a.md', first = 'r:A/a.md', second = 'r:B/a.md', third = 'r:docs/B/a.md'
  const tree = [{ children: [{ docId: 'r:remaining.md' }] }]
  const saved = [], writes = []
  const { actions, getState, drafts } = setup({
    readDoc: async docId => ({ doc: { ...documentFor(docId), rootId: 'r', relPath: docId.slice(2) } }),
    updatePrefs: async prefs => writes.push(prefs),
    saveDoc: async args => { saved.push(args); return { doc: documentFor(args.docId, args.text) } },
    moveDoc: async (docId, target) => {
      assert.deepEqual([docId, target], [starts, 'A'])
      assert.equal(writes.at(-1).preferences.fontSize, 'lg')
      return { doc: documentFor(first, '外部修改', 'v2'), moved: true, tree }
    },
    renameFolder: async (...args) => {
      assert.deepEqual(args, ['r', 'A', 'B'])
      return { tree, movedDocs: [{ oldDocId: first, newDocId: second }] }
    },
    moveFolder: async (...args) => {
      assert.deepEqual(args, ['r', 'B', 'docs'])
      return { tree, movedDocs: [{ oldDocId: second, newDocId: third }] }
    },
    deleteFolder: async (...args) => {
      assert.deepEqual(args, ['r', 'docs/B'])
      return { tree, deletedDocIds: [third] }
    },
  })
  await actions.openDoc(starts)
  actions.setEditorText('编辑中')
  actions.setViewMode('split')
  await actions.toggleStarDoc()
  await actions.toggleStarSection('s')
  actions.updatePrefs({ preferences: { fontSize: 'lg' } })
  await actions.moveDoc(starts, 'A')
  drafts.set('r:A/sub/missing.md', { text: '未列出', baseVersion: 'v' })
  drafts.set('r:AA/sub/missing.md', { text: '相邻', baseVersion: 'v' })
  drafts.set('other:A/x.md', { text: '另一个库', baseVersion: 'v' })
  await actions.renameFolder('r', 'A', 'B')
  await assert.rejects(actions.moveFolder('r', 'B', 'B/sub'), /自身/)
  await actions.moveFolder('r', 'B', 'docs')
  const s = getState()
  assert.equal(s.activeDocId, third)
  assert.equal(s.activeDoc.docId, third)
  assert.equal(s.activeDoc.relPath, 'docs/B/a.md')
  assert.equal(s.editorText, '编辑中')
  assert.equal(s.viewMode, 'split')
  assert.ok(s.dirty)
  assert.equal(s.workspace.preferences.lastDocId, third)
  assert.deepEqual(s.workspace.starredDocs, [third])
  assert.deepEqual(s.workspace.recentDocs, [third])
  assert.deepEqual(s.workspace.docPrefs[third].stars, ['s'])
  assert.equal(drafts.get(third).text, '编辑中')
  assert.equal(drafts.get('r:docs/B/sub/missing.md').text, '未列出')
  for (const key of [starts, first, second, 'r:A/sub/missing.md', 'r:B/sub/missing.md'])
    assert.equal(drafts.get(key), null)
  await actions.saveDoc()
  assert.equal(saved[0].docId, third)
  assert.equal(saved[0].version, 'v1')
  actions.setEditorText('另一个草稿')
  await actions.deleteFolder('r', 'docs/B')
  assert.equal(getState().activeDocId, 'r:remaining.md')
  assert.equal(getState().workspace.docPrefs[third], undefined)
  assert.deepEqual(getState().workspace.starredDocs, [])
  assert.deepEqual(getState().workspace.recentDocs, ['r:remaining.md'])
  assert.deepEqual(drafts.list().map(d => d.docId).sort(), ['other:A/x.md', 'r:AA/sub/missing.md'])
})

test('移动失败、幂等、并发保护、临时草稿与删空工作区', async () => {
  const pending = Promise.withResolvers()
  const { actions, getState, drafts } = setup({
    moveDoc: async (id, target) => {
      if (target === 'err') throw new Error('冲突')
      if (target === 'A') return { moved: false, tree: [] }
      return pending.promise
    },
    deleteFolder: async () => ({ deletedDocIds: [], tree: [] }),
  })
  await actions.openDoc('r:A/a.md')
  drafts.set = () => ({ ok: false, reason: 'quota' })
  actions.setEditorText('内存草稿')
  await assert.rejects(actions.moveDoc('r:A/a.md', 'err'), /冲突/)
  await actions.moveDoc('r:A/a.md', 'A')
  assert.equal(getState().activeDocId, 'r:A/a.md')
  const moving = actions.moveDoc('r:A/a.md', 'B')
  assert.equal(await actions.saveDoc(), false)
  assert.equal(await actions.openDoc('r:A/a.md'), false)
  pending.resolve({ doc: documentFor('r:B/a.md'), tree: [] })
  await moving
  assert.ok(!actions.hasDraft('r:A/a.md') && actions.hasDraft('r:B/a.md'))
  await actions.openDoc('r:B/a.md')
  assert.equal(getState().editorText, '内存草稿')
  await actions.deleteFolder('r', 'B')
  assert.equal(getState().activeDoc, null)
  assert.equal(getState().activeDocId, null)
  assert.equal(getState().editorText, '')
  assert.equal(actions.hasDraft('r:B/a.md'), false)
})
