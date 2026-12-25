import { EditorView } from '@codemirror/view'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { App } from '../App'
import { createDraftStore } from '../store/drafts'
import { createWorkbenchStore, WorkbenchContext } from '../store/workbenchStore'
import { alpha, docResponse, fakeBackend } from './fixtures'

async function start(text: string, txt = false, readOnly = false) {
  const backend = fakeBackend({ outlineOpen: true })
  const result = docResponse(alpha, text)
  Object.assign(result.doc, { readOnly, kind: txt ? 'structured-txt' : 'markdown', ext: txt ? '.txt' : '.md' })
  backend.docs.set(alpha, result)
  let count = 1
  backend.on('doc/save', body => ({ ...result, doc: { ...result.doc, text: body.text, version: 'v' + ++count } }))
  const drafts = createDraftStore()
  const store = createWorkbenchStore(backend.client, drafts)
  render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
  await act(() => store.getState().bootstrap())
  const tab = () => store.getState().tabs[0]
  const saved = async (text: string, n: number) => {
    await waitFor(() => expect(tab().document?.doc.text).toBe(text))
    expect(tab()).toMatchObject({ text, dirty: false, saving: false })
    expect(backend.requests('doc/save')).toHaveLength(n)
    expect(backend.requests('doc/save').at(-1)).toMatchObject({ text, version: 'v' + n })
  }
  return { store, backend, tab, drafts, saved }
}
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const tool = (where: string, name: string) =>
  fireEvent.click(within(screen.getByRole('group', { name: where + ' 的操作' })).getByRole('button', { name }))
function fill(name: string, value: string) {
  const input = screen.getByRole('textbox', { name })
  fireEvent.change(input, { target: { value } })
  return input
}

it('edits and appends a Markdown subtree in split view then creates and deletes a chapter', { timeout: 15_000 }, async () => {
  const prefix = '---\n标签: 示例\n---\n序言\n'
  const body = '## 章节一\n### 子章节\n原文\n'
  const next = '## 章节二\n末行'
  const { saved, backend } = await start(prefix + body + next)
  click('分栏')
  const editor = EditorView.findFromDOM(await screen.findByLabelText('文档编辑器'))!
  tool('章节一', '编辑本段')
  expect(screen.getByLabelText('段落原文')).toHaveValue(body)
  fireEvent.keyDown(fill('段落原文', '取消的内容'), { key: 'Escape' })
  expect(backend.requests('doc/save')).toHaveLength(0)
  tool('章节一', '编辑本段')
  const updated = body.replace('原文', '修改')
  fireEvent.keyDown(fill('段落原文', updated), { key: 's', metaKey: true })
  await saved(prefix + updated + next, 1)
  expect(editor.state.doc.toString()).toBe(prefix + updated + next)
  expect(screen.getByText('已保存段落')).toBeVisible()
  tool('章节一', '追加内容')
  const box = fill('追加内容', '追加')
  fireEvent.keyDown(box, { key: 'Enter', isComposing: true })
  expect(backend.requests('doc/save')).toHaveLength(1)
  fireEvent.keyDown(box, { key: 'Enter' })
  const added = prefix + updated + '追加\n' + next
  await saved(added, 2)
  click('新建章节')
  fill('标题', '章节三')
  fill('段落原文', '备注')
  click('保存 ⌘S')
  await saved(added + '\n\n## 章节三\n备注', 3)
  expect(screen.getByRole('heading', { name: '章节三' })).toBeVisible()
  tool('章节一', '删除本段')
  expect(screen.getByRole('dialog')).toHaveTextContent('子章节')
  click('确认删除')
  await saved(prefix + next + '\n\n## 章节三\n备注', 4)
  expect(screen.queryByRole('heading', { name: '子章节' })).toBeNull()
})

it('protects frontmatter in a headingless body', async () => {
  const prefix = '---\n标签: 示例\n---\n'
  const { saved } = await start(prefix + '备注')
  tool('正文', '编辑本段')
  expect(screen.getByLabelText('段落原文')).toHaveValue('备注')
  fireEvent.keyDown(fill('段落原文', '正文内容'), { key: 's', ctrlKey: true })
  await saved(prefix + '正文内容', 1)
})

it('copies raw sections and clean TXT values and saves individual lines and blocks', async () => {
  const source = '#######章节一\r\n账号: 示例 # 备注\r\n$ git status # 说明\r\n普通行\r\n# 二'
  const { saved, backend } = await start(source, true)
  const writeText = vi.fn(async () => {})
  const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  try {
    tool('章节一', '复制本段')
    for (const n of [2, 3, 4]) tool('第 ' + n + ' 行', '复制值')
    expect(writeText.mock.calls).toEqual([[source.slice(0, -3)], ['示例'], ['git status'], ['普通行']])
    await act(async () => {})
  } finally {
    if (descriptor) Object.defineProperty(navigator, 'clipboard', descriptor)
    else Reflect.deleteProperty(navigator, 'clipboard')
  }
  tool('第 2 行', '编辑该行')
  fireEvent.keyDown(fill('编辑该行', '账号: 修改'), { key: 'Enter' })
  const edited = source.replace('示例 # 备注', '修改')
  await saved(edited, 1)
  tool('第 3 行', '删除该行')
  click('取消')
  expect(backend.requests('doc/save')).toHaveLength(1)
  tool('第 3 行', '删除该行')
  click('确认删除')
  const removed = edited.replace('$ git status # 说明\r\n', '')
  await saved(removed, 2)
  tool('二', '追加内容')
  fireEvent.keyDown(fill('追加内容', '备注'), { key: 'Enter' })
  await saved(removed + '\r\n备注', 3)
  tool('二', '编辑本段')
  fireEvent.keyDown(fill('段落原文', '# 三\n新备注'), { key: 's', metaKey: true })
  const changed = removed.replace('# 二', '# 三\r\n新备注')
  await saved(changed, 4)
  click('新建文本段')
  fill('标题', '四')
  click('保存 ⌘S')
  await saved(changed + '\r\n\r\n# 四', 5)
})

it('requires explicit deletion of the last TXT line and saves the empty file once', async () => {
  const { backend, saved } = await start('备注', true)
  tool('第 1 行', '删除该行')
  expect(backend.requests('doc/save')).toHaveLength(0)
  click('确认删除')
  await saved('', 1)
  expect(backend.requests('doc/save')[0]).toMatchObject({ confirmEmpty: true })
})

it.each([true, false])('keeps copy but rejects all writes on read-only documents (TXT %s)', async txt => {
  const { backend, store } = await start('# 一\n备注\n# 二', txt, true)
  expect(screen.getAllByRole('button', { name: '复制本段' })).toHaveLength(2)
  expect(screen.queryByRole('button', { name: '编辑本段' })).toBeNull()
  expect(screen.queryByRole('button', { name: '编辑该行' })).toBeNull()
  expect(screen.queryByRole('button', { name: /新建章节|新建文本段|上移 |下移 / })).toBeNull()
  expect(document.querySelector('.drag-handle')).toBeNull()
  await act(() => store.getState().commitText(alpha, '# 一\n备注\n# 二', '覆写', '成功'))
  expect(backend.requests('doc/save')).toHaveLength(0)
})

it.each(['inline', 'outline'])('keeps the %s draft and offers Diff on 409 without success feedback', async mode => {
  const source = '# 一\n正文\n# 二'
  const { backend, tab, drafts, store } = await start(source)
  backend.fetcher.mockResolvedValueOnce(Response.json({ error: '版本冲突', code: 'CONFLICT' }, { status: 409 }))
  if (mode === 'inline') {
    tool('一', '编辑本段')
    const box = fill('段落原文', '# 一\n本地')
    await act(() => store.getState().onEvent({ type: 'doc_changed', docId: alpha, rootId: 'default', version: 'v2', mtimeMs: 1 }))
    fireEvent.keyDown(box, { key: 's', metaKey: true })
  } else click('上移 二')
  const text = mode === 'inline' ? '# 一\n本地\n# 二' : '# 二\n# 一\n正文'
  await waitFor(() => expect(tab()).toMatchObject({ externalChanged: true, dirty: true, text, baseVersion: 'v1' }))
  expect(drafts.get(alpha)?.text).toBe(text)
  expect(screen.getByRole('button', { name: '对比差异' })).toBeVisible()
  expect(screen.queryByRole('button', { name: '删除本段' })).toBeNull()
  expect(document.querySelector('.drag-handle')).toBeNull()
  expect(backend.requests('doc/save')).toHaveLength(1)
  expect(tab().document?.docPrefs.originalOrder).toBeUndefined()
  expect(store.getState().toast?.message).toContain('草稿已保留')
})

it('moves legacy TXT from the step buttons and restores in split mode', async () => {
  const source = '序言\n# 一\n内容\n\n#######二\n末行\n'
  const { saved, tab } = await start(source, true)
  click('分栏')
  const editor = EditorView.findFromDOM(await screen.findByLabelText('文档编辑器'))!
  expect(screen.getByRole('button', { name: '上移 一' })).toBeDisabled()
  click('下移 一')
  const next = '序言\n#######二\n末行\n\n# 一\n内容\n'
  await saved(next, 1)
  expect(editor.state.doc.toString()).toBe(next)
  expect(tab().document?.docPrefs.originalOrder).toEqual(['一|1', '二|1'])
  expect(screen.getByText('已调整章节顺序并同步原文件')).toBeVisible()
  click('恢复原序')
  await saved(source, 2)
  expect(tab().document?.docPrefs.originalOrder).toEqual([])
})

it('cancels captured drags and inserts before an earlier sibling only on pointerup', async () => {
  const { backend, saved } = await start('# 一\n## 子章节\n# 二\n# 三')
  const target = screen.getByRole('button', { name: '一' })
  const handle = screen.getByRole('button', { name: '三' }).closest('li')!.querySelector('.drag-handle')!
  Object.assign(handle, { setPointerCapture: vi.fn(), hasPointerCapture: () => false })
  vi.spyOn(target.closest('li')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 18, 100, 30))
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => target })
  try {
    for (const cancel of [true, false]) {
      fireEvent.pointerDown(handle, { button: 0, pointerId: 4, clientY: 115 })
      fireEvent.pointerMove(handle, { pointerId: 4, clientY: 22 })
      expect(target.closest('li')).toHaveClass('insert-above')
      expect(backend.requests('doc/save')).toHaveLength(0)
      if (cancel) {
        fireEvent.pointerCancel(handle, { pointerId: 4 })
        expect(document.querySelector('.insert-above')).toBeNull()
      }
      fireEvent.pointerUp(handle, { pointerId: 4, clientY: 22 })
    }
    await saved('# 三\n# 一\n## 子章节\n# 二', 1)
  } finally { Reflect.deleteProperty(document, 'elementFromPoint') }
})

it('refuses stale split-view ranges and retains both buffers until cancel', async () => {
  const { backend, store, tab, drafts } = await start('# 一\n原文')
  click('分栏')
  await screen.findByLabelText('文档编辑器')
  tool('一', '编辑本段')
  fill('段落原文', '未提交')
  act(() => store.getState().edit(alpha, '# 二\n编辑器草稿'))
  await waitFor(() => expect(screen.getByRole('button', { name: '保存 ⌘S' })).toBeDisabled())
  expect(screen.getByLabelText('段落原文')).toHaveValue('未提交')
  fireEvent.keyDown(screen.getByLabelText('段落原文'), { key: 's', metaKey: true })
  expect(backend.requests('doc/save')).toHaveLength(0)
  expect(tab().text).toBe('# 二\n编辑器草稿')
  expect(drafts.get(alpha)?.text).toBe('# 二\n编辑器草稿')
  fireEvent.keyDown(screen.getByLabelText('段落原文'), { key: 'Escape' })
  expect(tab().inline).toBeUndefined()
})
