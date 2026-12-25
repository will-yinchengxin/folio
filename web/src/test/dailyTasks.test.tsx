import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { toggleTask } from '../features/reader/markdownPipeline'
import { markdownParser } from '../features/outline/outlineParser'
import { createDraftStore } from '../store/drafts'
import { App } from '../App'
import { createWorkbenchStore, WorkbenchContext, type WorkbenchStore } from '../store/workbenchStore'
import type { IndexedTask, RootNode, TaskQuery, TaskResult } from '../types/api'
import { dailyNote } from '../utils/dailyNote'
import { localDate } from '../utils/templates'
import { alpha, beta, bootstrapResponse, docResponse, fakeBackend, file, rootNode } from './fixtures'

const archive = { ...rootNode(), id: 'archive', rootId: 'archive', name: 'Archive', builtin: false,
  readOnly: true, children: [], fileCount: 0, folderCount: 0 }
const remoteId = 'archive:Remote.md'
const stores: WorkbenchStore[] = []
afterEach(() => {
  stores.splice(0).forEach(store => store.getState().dispose())
  vi.useRealTimers()
})

async function start(backend: ReturnType<typeof fakeBackend>, drafts = createDraftStore()) {
  const store = createWorkbenchStore(backend.client, drafts)
  stores.push(store)
  render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
  await act(() => store.getState().bootstrap())
  return store
}

function indexed(docId: string, text: string, checked = false, readOnly = false): IndexedTask {
  const { doc } = docResponse(docId)
  return { docId, name: doc.name!, rootId: readOnly ? 'archive' : 'default', rootName: readOnly ? 'Archive' : 'Notes',
    relPath: doc.relPath, text, lineNumber: 3, checked, readOnly, sectionTitle: 'Sprint' }
}
const launch = indexed(alpha, 'Launch')
const review = indexed(beta, 'Review')
const remote = indexed(remoteId, 'Remote review', false, true)
const taskSource = (item: IndexedTask) => `## Sprint\n\n${item.docId === alpha ? '> > 1)' : '-'} [${item.checked ? 'x' : ' '}] ${item.text}\n`

function taskBackend() {
  const backend = fakeBackend()
  const bootstrap = bootstrapResponse()
  bootstrap.workspace.roots.push(archive)
  bootstrap.tree.push(archive)
  backend.on('bootstrap', () => bootstrap)
  backend.on('tree', () => ({ tree: bootstrap.tree, roots: bootstrap.workspace.roots }))
  const items = [launch, review, remote].map(item => ({ ...item }))
  for (const item of items) {
    const result = docResponse(item.docId, taskSource(item))
    result.metadata.tasks = [item]
    backend.docs.set(item.docId, { ...result, doc: { ...result.doc, readOnly: item.readOnly } })
  }
  function taskResults({ query, rootId, status }: TaskQuery): TaskResult {
    const matched = items.filter(item => (!rootId || rootId === item.rootId) &&
      (!query || item.text.toLowerCase().includes(query.toLowerCase())))
    const doneCount = matched.filter(item => item.checked).length
    const results = matched.filter(item => !status || status === 'all' || (status === 'done') === item.checked)
    return { total: results.length, openCount: matched.length - doneCount, doneCount, truncated: false, items: results }
  }
  backend.on('tasks', taskResults)
  backend.on('doc/save', ({ docId, text, version }) => {
    const current = backend.docs.get(docId)!
    expect(version).toBe(current.doc.version)
    const item = items.find(item => item.docId === docId)!
    item.checked = !item.checked
    expect(text).toBe(taskSource(item))
    const saved = docResponse(docId, text, 'v2')
    saved.metadata.tasks = [item]
    backend.docs.set(docId, saved)
    return saved
  })
  return { ...backend, items, taskResults }
}

function button(name: string | RegExp) { return screen.getByRole('button', { name }) }
function command(term: string) {
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
  const input = screen.getByRole('combobox', { name: '搜索文档或命令' })
  fireEvent.change(input, { target: { value: '> ' + term } })
  fireEvent.keyDown(input, { key: 'Enter' })
}
const conflict = () => Response.json({ error: '已存在或版本已变化', code: 'CONFLICT', details: {} }, { status: 409 })

it('filters grouped tasks, keeps status counts and opens a source line', async () => {
  const backend = taskBackend()
  backend.items[1].checked = true
  const store = await start(backend)
  fireEvent.click(button('待办'))
  expect(await screen.findByRole('button', { name: '未完成 2' })).toHaveAttribute('aria-pressed', 'true')
  expect(backend.requests('tasks')).toEqual([{ status: 'open' }])
  expect(button('全部 3')).toBeVisible()
  const group = within(screen.getByRole('region', { name: 'Alpha.md' }))
  expect(group.getByText('Notes/folder')).toBeVisible()
  expect(group.getByLabelText('1 条待办')).toBeVisible()
  expect(group.getByText('Sprint')).toBeVisible()
  const checkbox = screen.getByRole('checkbox', { name: '完成待办：Remote review' })
  expect(checkbox).toBeDisabled()
  expect(checkbox.parentElement).toHaveAttribute('data-tooltip', '只读目录中的待办无法直接修改')
  fireEvent.click(checkbox)
  await act(() => store.getState().toggleTaskItem(remote))
  expect(backend.requests('doc/save')).toEqual([])
  expect(store.getState().toast?.message).toBe('只读目录中的待办无法直接修改')

  fireEvent.click(button('全部 3'))
  expect(await screen.findByRole('region', { name: 'Beta.md' })).toBeVisible()
  fireEvent.click(button('已完成 1'))
  expect(await screen.findByRole('button', { name: '已完成 1' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.queryByRole('region', { name: 'Alpha.md' })).toBeNull()
  expect(button('未完成 2')).toBeVisible()
  fireEvent.change(screen.getByRole('combobox', { name: '待办目录' }), { target: { value: 'default' } })
  await screen.findByRole('button', { name: '全部 2' })
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索待办' }), { target: { value: 'review' } })
  expect(await screen.findByRole('button', { name: '未完成 0' })).toBeVisible()
  expect(backend.requests('tasks').at(-1)).toEqual({ status: 'done', query: 'review', rootId: 'default' })
  fireEvent.click(button('Review'))
  await waitFor(() => expect(store.getState().jump).toMatchObject({ docId: beta, line: 3 }))
  expect(store.getState().activeDocId).toBe(beta)
})

it('saves a checked task from a clean tab and from an unopened document using each base version', async () => {
  const backend = taskBackend()
  const store = await start(backend)
  fireEvent.click(button('待办'))
  fireEvent.click(await screen.findByRole('checkbox', { name: '完成待办：Launch' }))
  await screen.findByRole('button', { name: '已完成 1' })
  expect(store.getState().tabs[0]).toMatchObject({ id: alpha, dirty: false, text: taskSource({ ...launch, checked: true }), baseVersion: 'v2' })
  expect(backend.requests('doc/read')).toEqual([{ docId: alpha }])

  fireEvent.click(screen.getByRole('checkbox', { name: '完成待办：Review' }))
  await screen.findByRole('button', { name: '已完成 2' })
  expect(backend.requests('doc/save')).toEqual([launch, review].map(item => ({
    docId: item.docId, text: taskSource({ ...item, checked: true }), version: 'v1',
  })))
  expect(backend.requests('doc/read')).toEqual([{ docId: alpha }, { docId: beta }])
  expect(store.getState().tabs.map(tab => tab.id)).toEqual([alpha])
})

it('jumps to a task with an unsaved draft and preserves its text', async () => {
  const backend = taskBackend()
  const store = await start(backend)
  const draft = taskSource(launch) + '\n我的私人草稿'
  act(() => store.getState().edit(alpha, draft))
  fireEvent.click(button('待办'))
  fireEvent.click(await screen.findByRole('checkbox', { name: '完成待办：Launch' }))
  await screen.findByText('该文档有未保存变更，已定位到对应待办行')
  expect(store.getState().jump).toMatchObject({ docId: alpha, line: 3 })
  expect(store.getState().tabs[0]).toMatchObject({ dirty: true, text: draft, baseVersion: 'v1' })
  expect(backend.requests('doc/save')).toEqual([])
})

it.each(['shifted', 'fenced', 'indented', 'section', 'readonly', 'conflict'] as const)('refreshes the task index after a %s document change', async scenario => {
  const backend = taskBackend()
  const store = await start(backend)
  fireEvent.click(button('待办'))
  await screen.findByRole('checkbox', { name: '完成待办：Review' })
  const latest = backend.docs.get(beta)!
  latest.doc.version = 'v2'
  if (scenario === 'shifted') {
    latest.doc.text = '## Sprint\n\n- [ ] Other task\n- [ ] Review\n'
    latest.metadata.tasks = [{ ...review, text: 'Other task' }, { ...review, lineNumber: 4 }]
  }
  if (scenario === 'fenced') {
    latest.doc.text = '```\n\n- [ ] Review\n```'
    latest.metadata.tasks = []
  }
  if (scenario === 'indented') latest.doc.text = '## Sprint\n\n    - [ ] Review\n'
  if (scenario === 'section') latest.doc.text = '## Other\n\n- [ ] Review\n'
  if (scenario === 'readonly') latest.doc.readOnly = true
  if (scenario === 'conflict') backend.on('doc/save', conflict)
  await act(() => store.getState().toggleTaskItem(review))
  expect(backend.requests('tasks')).toHaveLength(2)
  expect(backend.requests('doc/save')).toEqual(scenario === 'conflict'
    ? [{ docId: beta, text: taskSource({ ...review, checked: true }), version: 'v2' }] : [])
  expect(store.getState().toast?.message).toBe({
    shifted: '待办所在行已变化，请确认刷新后的列表',
    fenced: '待办所在行已变化，请确认刷新后的列表',
    indented: '待办所在行已变化，请确认刷新后的列表',
    section: '待办所在行已变化，请确认刷新后的列表',
    readonly: '只读目录中的待办无法直接修改',
    conflict: '磁盘版本已变更，请确认刷新后的待办列表',
  }[scenario])
})

it('coalesces workspace events and refreshes only while the tasks panel is selected', async () => {
  const backend = taskBackend()
  const store = await start(backend)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  await act(async () => { store.getState().setRail('tasks') })
  const changed = { type: 'doc_changed', docId: beta, rootId: 'default', version: 'v2', mtimeMs: 2 } as const
  await act(async () => {
    backend.items[1].checked = true
    await store.getState().onEvent(changed)
    await store.getState().onEvent({ type: 'doc_deleted', docId: 'default:Missing.md', rootId: 'default' })
    await store.getState().onEvent({ type: 'tree_changed', rootId: 'default' })
    await vi.advanceTimersByTimeAsync(109)
  })
  expect(backend.requests('tasks')).toHaveLength(1)
  await act(() => vi.advanceTimersByTimeAsync(1))
  expect(backend.requests('tasks')).toHaveLength(2)
  expect(button('已完成 1')).toBeVisible()
  await act(async () => {
    store.getState().setRail('files')
    await store.getState().onEvent(changed)
    await vi.advanceTimersByTimeAsync(110)
  })
  expect(backend.requests('tasks')).toHaveLength(2)
})

it('clears the selected directory when its mount is removed', async () => {
  const backend = taskBackend()
  const store = await start(backend)
  const tree = [rootNode()]
  backend.on('roots/remove', () => ({ tree, roots: tree }))
  backend.on('tree', () => ({ tree, roots: tree }))
  await act(async () => { store.getState().setRail('tasks') })
  fireEvent.change(screen.getByRole('combobox', { name: '待办目录' }), { target: { value: 'archive' } })
  await screen.findByRole('region', { name: 'Remote.md' })
  await act(() => store.getState().unmount('archive'))
  await screen.findByRole('region', { name: 'Alpha.md' })
  expect(screen.queryByRole('combobox', { name: '待办目录' })).toBeNull()
  expect(backend.requests('tasks').at(-1)).toEqual({ status: 'open' })
})

function dailyBackend(roots: RootNode[], rootId = 'default', external = false) {
  const backend = fakeBackend()
  const bootstrap = bootstrapResponse()
  const note = dailyNote()
  const id = `${rootId}:${note.relPath}`
  let tree = roots
  const updateFolder = (doc = false) => {
    tree = tree.map(root => root.id === rootId ? { ...root, children: [
      ...root.children.filter(node => node.relPath !== note.folderPath),
      { type: 'folder', rootId, name: note.folderPath, relPath: note.folderPath,
        children: doc ? [{ ...file(id), rootId }] : [] },
    ] } : root)
  }
  const rootsResponse = () => ({ tree, roots: bootstrap.workspace.roots })
  bootstrap.tree = tree
  bootstrap.workspace.roots = tree
  backend.on('bootstrap', () => bootstrap)
  backend.on('tree', rootsResponse)
  backend.on('doc/folder', () => {
    updateFolder()
    return external ? conflict() : { folderPath: note.folderPath, tree }
  })
  backend.on('doc/create', ({ content }) => {
    updateFolder(true)
    const result = docResponse(id, external ? '外部创建的笔记' : content)
    result.doc.rootId = rootId
    backend.docs.set(id, result)
    return external ? conflict() : { doc: result.doc, tree }
  })
  backend.on('tasks', () => ({ items: [], total: 0, openCount: 0, doneCount: 0, truncated: false }))
  return { ...backend, id }
}

it('builds the dated template from the local date and preserves its empty task marker', () => {
  const note = dailyNote(new Date(2026, 0, 2, 0, 1))
  expect(note.relPath).toBe('日记/2026-01-02.md')
  expect(note.content).toBe('# 2026-01-02\n\n#日记\n\n日期：2026-01-02\n\n## 今日焦点\n\n- [ ] \n\n## 记录\n\n## 回顾\n')
})

it('creates once from rapid sidebar activation and reopens from both modifiers and the palette', async () => {
  const fallback = { ...archive, readOnly: false }
  const backend = dailyBackend([fallback, rootNode()])
  const store = await start(backend)
  expect(screen.queryByRole('dialog', { name: '快捷键速查' })).toBeNull()
  fireEvent.click(button('快捷键速查'))
  const help = screen.getByRole('dialog', { name: '快捷键速查' })
  expect(within(help).getByText('打开今日笔记').nextElementSibling).toHaveTextContent(/(?:⌘|Ctrl\+)Shift\+D/)
  fireEvent.click(within(help).getByRole('button', { name: '完成' }))
  fireEvent.keyDown(window, { key: 'd', metaKey: true })
  expect(backend.requests('doc/create')).toEqual([])

  const daily = button('今日笔记')
  fireEvent.click(daily)
  fireEvent.click(daily)
  await waitFor(() => expect(store.getState().view).toBe('edit'))
  expect(store.getState().activeDocId).toBe(backend.id)
  expect(backend.requests('doc/folder')).toEqual([{ rootId: 'default', name: '日记' }])
  expect(backend.requests('doc/create')).toEqual([{
    rootId: 'default', folderPath: '日记', name: localDate() + '.md',
    content: expect.stringContaining('## 今日焦点\n\n- [ ] '),
  }])
  for (const modifier of ['metaKey', 'ctrlKey'] as const) {
    await act(() => store.getState().openDoc(alpha))
    expect(fireEvent.keyDown(window, { key: 'D', [modifier]: true, shiftKey: true })).toBe(false)
    await waitFor(() => expect(store.getState().activeDocId).toBe(backend.id))
  }
  await act(() => store.getState().openDoc(alpha))
  command('daily note')
  await waitFor(() => expect(store.getState().activeDocId).toBe(backend.id))
  expect(backend.requests('doc/create')).toHaveLength(1)
  expect(store.getState().tabs.filter(tab => tab.id === backend.id)).toHaveLength(1)
  command('todo checklist')
  expect(store.getState().rail).toBe('tasks')
  expect(await screen.findByRole('button', { name: '未完成 0' })).toBeVisible()
})

it('opens an externally created note after both create calls conflict', async () => {
  const backend = dailyBackend([rootNode()], 'default', true)
  const store = await start(backend)
  await act(() => store.getState().openDailyNote())
  expect(backend.requests('doc/folder')).toHaveLength(1)
  expect(backend.requests('doc/create')).toHaveLength(1)
  expect(backend.requests('tree')).toHaveLength(1)
  expect(store.getState().activeDocId).toBe(backend.id)
  expect(store.getState().tabs.find(tab => tab.id === backend.id)?.text).toBe('外部创建的笔记')
  expect(store.getState().view).toBe('edit')
  expect(store.getState().toast).toBeNull()
})

it('chooses the first online writable fallback with an existing journal folder', async () => {
  const fallback: RootNode = { ...archive, readOnly: false, children: [
    { type: 'folder', rootId: 'archive', name: '日记', relPath: '日记', children: [] },
  ] }
  const backend = dailyBackend([{ ...rootNode(), exists: false }, fallback], fallback.id)
  const store = await start(backend)
  await act(() => store.getState().openDailyNote())
  expect(backend.requests('doc/folder')).toEqual([])
  expect(backend.requests('doc/create')).toEqual([expect.objectContaining({ rootId: 'archive', folderPath: '日记' })])
  expect(store.getState().activeDocId).toBe(backend.id)
})

it('explains when the workspace has no online writable root', async () => {
  const backend = dailyBackend([{ ...rootNode(), readOnly: true }, { ...archive, readOnly: false, exists: false }])
  const store = await start(backend)
  await act(() => store.getState().openDailyNote())
  expect(store.getState().toast?.message).toBe('当前没有可写目录，无法创建今日笔记')
  expect(backend.requests('doc/folder')).toEqual([])
  expect(backend.requests('doc/create')).toEqual([])
})

it('protects a clean open tab with competing drafts when toggling', async () => {
  const backend = taskBackend()
  const drafts = createDraftStore()
  const store = await start(backend, drafts)
  for (const text of ['竞争版本 A', '竞争版本 B']) createDraftStore().set(alpha, { text, baseVersion: 'v1' })
  await act(() => store.getState().openDoc(alpha))
  expect(store.getState().tabs[0].dirty).toBe(false)
  expect(store.getState().draftConflicts).toContain(alpha)
  await act(() => store.getState().toggleTaskItem(launch))
  expect(backend.requests('doc/save')).toEqual([])
  expect(store.getState().jump).toMatchObject({ docId: alpha, line: 3 })
  expect(store.getState().toast?.message).toContain('草稿冲突')
  expect(drafts.list(alpha)).toHaveLength(2)
})

it('opens a closed document with its local draft instead of saving a task', async () => {
  const backend = taskBackend()
  const drafts = createDraftStore()
  const store = await start(backend, drafts)
  const text = taskSource(review) + '本地草稿'
  drafts.set(beta, { text, baseVersion: 'v1' })
  await act(() => store.getState().toggleTaskItem(review))
  expect(backend.requests('doc/save')).toEqual([])
  expect(store.getState().jump).toMatchObject({ docId: beta, line: 3 })
  expect(store.getState().tabs.find(tab => tab.id === beta)).toMatchObject({ dirty: true, text })
  expect(store.getState().toast?.message).toContain('未保存草稿')
})

it('rechecks competing drafts created during doc/read before toggling', async () => {
  const backend = taskBackend()
  const drafts = createDraftStore()
  const store = await start(backend, drafts)
  let release!: () => void
  const reading = new Promise<void>(resolve => { release = resolve })
  backend.on('doc/read', async ({ docId }) => {
    await reading
    return backend.docs.get(docId)!
  })
  await act(async () => {
    const writing = store.getState().toggleTaskItem(review)
    expect(backend.requests('doc/read').at(-1)).toEqual({ docId: beta })
    for (const text of ['甲', '乙']) createDraftStore().set(beta, { text, baseVersion: 'v1' })
    release()
    await writing
  })
  expect(backend.requests('doc/save')).toEqual([])
  expect(store.getState().jump).toMatchObject({ docId: beta, line: 3 })
  expect(store.getState().draftConflicts).toContain(beta)
  expect(drafts.list(beta)).toHaveLength(2)
})

it('checks the task line without requiring a metadata task list', async () => {
  const backend = taskBackend()
  backend.docs.get(beta)!.metadata.tasks = []
  const store = await start(backend)
  await act(() => store.getState().toggleTaskItem(review))
  expect(backend.requests('doc/save')).toEqual([{ docId: beta, version: 'v1', text: taskSource({ ...review, checked: true }) }])
})

it('only toggles actual GFM task markers including filled journal placeholders', () => {
  const template = dailyNote().content
  const marker = template.split('\n').indexOf('- [ ] ') + 1
  expect(JSON.stringify(markdownParser.parse(template))).toContain('"checked":null')
  expect(toggleTask(template, marker)).toBe(template)
  expect(toggleTask(template.replace('- [ ] ', '- [ ] 阅读'), marker)).toBe(template.replace('- [ ] ', '- [x] 阅读'))
  for (const example of ['    - [ ] example', '\t- [ ] tab']) expect(toggleTask(example, 1)).toBe(example)
  const fenced = '- > ~~~\n  > - [ ] fake\n  > ~~~'
  expect(toggleTask(fenced, 2)).toBe(fenced)
  expect(toggleTask('- 父项\n    - [ ] 子任务', 2)).toBe('- 父项\n    - [x] 子任务')
  const quotedHeading = '## Sprint\n> # 引用标题\n- [ ] Review'
  expect(toggleTask(quotedHeading, 3, review)).toBe(quotedHeading.replace('[ ]', '[x]'))
})

function staleDailyBackend() {
  const id = 'default:' + dailyNote().relPath
  const backend = dailyBackend([rootNode(alpha, id)])
  backend.on('tree', () => ({ roots: [rootNode()], tree: [rootNode()] }))
  return backend
}

it('refreshes a stale daily tree on 404 and creates the missing note once', async () => {
  const backend = staleDailyBackend()
  const store = await start(backend)
  await act(() => store.getState().openDailyNote())
  expect(backend.requests('tree')).toHaveLength(1)
  expect(backend.requests('doc/create')).toHaveLength(1)
  expect(backend.requests('doc/read').slice(1)).toEqual([{ docId: backend.id }, { docId: backend.id }])
  expect(store.getState().tabs.find(tab => tab.id === backend.id)).toMatchObject({ text: dailyNote().content, error: undefined })
  expect(store.getState().view).toBe('edit')
})

it.each(['forbidden', 'network', 'draft', 'still missing'])('limits stale daily note recovery on %s', async reason => {
  const backend = staleDailyBackend()
  const drafts = createDraftStore()
  const store = await start(backend, drafts)
  if (reason === 'draft') drafts.set(backend.id, { text: '保留草稿', baseVersion: 'v1' })
  else backend.on('doc/read', () => {
    if (reason === 'network') throw new Error('offline')
    return Response.json({ code: reason === 'forbidden' ? 'FORBIDDEN' : 'NOT_FOUND' }, { status: reason === 'forbidden' ? 403 : 404 })
  })
  await act(() => store.getState().openDailyNote())
  expect(backend.requests('tree')).toHaveLength(['forbidden', 'network'].includes(reason) ? 0 : 1)
  expect(backend.requests('doc/create')).toHaveLength(reason === 'still missing' ? 1 : 0)
  expect(backend.requests('doc/read')).toHaveLength(reason === 'still missing' ? 3 : 2)
  if (reason === 'draft') expect(drafts.get(backend.id)?.text).toBe('保留草稿')
})
