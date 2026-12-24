import { describe, expect, it } from 'vitest'
import { createDraftStore } from '../store/drafts'
import { createWorkbenchStore } from '../store/workbenchStore'
import { alpha, beta, docResponse, fakeBackend, rootNode, trashItem } from './fixtures'

const change = (docId: string, version: string) => ({
  type: 'doc_changed' as const, docId, version, rootId: 'default', mtimeMs: 1000,
})
const fileTarget = { rootId: 'default', folderPath: 'folder', name: 'Alpha.md', docId: alpha }

describe('workbench navigation', () => {
  it('opens tabs once, traverses history and closes to the neighboring tab', async () => {
    const { client } = fakeBackend()
    const store = createWorkbenchStore(client)
    await store.getState().bootstrap()
    await store.getState().openDoc(beta)
    await store.getState().openDoc(alpha)
    expect(store.getState().tabs.map(tab => tab.id)).toEqual([alpha, beta])
    store.getState().navigate(-1)
    expect(store.getState().activeDocId).toBe(beta)
    store.getState().navigate(1)
    expect(store.getState().activeDocId).toBe(alpha)
    store.getState().closeTab(alpha)
    expect(store.getState().activeDocId).toBe(beta)
    store.getState().closeTab(beta)
    expect(store.getState()).toMatchObject({ activeDocId: null, tabs: [] })
  })

  it('restores saved tabs and respects an intentionally empty workspace', async () => {
    const restored = createWorkbenchStore(fakeBackend({ lastDocId: beta, openTabs: [alpha, beta, 'default:missing.md'] }).client)
    await restored.getState().bootstrap()
    expect(restored.getState().activeDocId).toBe(beta)
    expect(restored.getState().tabs.map(tab => tab.id)).toEqual([alpha, beta])
    const empty = createWorkbenchStore(fakeBackend({ lastDocId: null, openTabs: [] }).client)
    await empty.getState().bootstrap()
    expect(empty.getState()).toMatchObject({ activeDocId: null, tabs: [] })
  })
})

describe('file synchronization', () => {
  it('refreshes a clean document and protects a dirty draft from subsequent SSE writes', async () => {
    const backend = fakeBackend()
    const drafts = createDraftStore()
    const store = createWorkbenchStore(backend.client, drafts)
    await store.getState().bootstrap()
    backend.docs.set(alpha, docResponse(alpha, '# Disk version 2', 'v2'))
    await store.getState().onEvent(change(alpha, 'v2'))
    expect(store.getState().tabs[0]).toMatchObject({ text: '# Disk version 2', baseVersion: 'v2', externalChanged: false })
    store.getState().edit(alpha, '# Local draft')
    backend.docs.set(alpha, docResponse(alpha, '# Disk version 3', 'v3'))
    await store.getState().onEvent(change(alpha, 'v3'))
    expect(store.getState().tabs[0]).toMatchObject({ text: '# Local draft', baseVersion: 'v2', dirty: true, externalChanged: true })
    expect(drafts.get(alpha)?.text).toBe('# Local draft')
    expect(backend.requests('doc/read')).toHaveLength(2)
  })

  it('retains edits typed during an optimistic save and ignores its own SSE version', async () => {
    const backend = fakeBackend()
    const drafts = createDraftStore()
    const store = createWorkbenchStore(backend.client, drafts)
    await store.getState().bootstrap()
    store.getState().edit(alpha, 'submitted')
    let finish!: (value: ReturnType<typeof docResponse>) => void
    backend.on('doc/save', body => {
      expect(body.version).toBe('v1')
      expect(body.text).toBe('submitted')
      return new Promise(resolve => { finish = resolve })
    })
    const saving = store.getState().save(alpha)
    expect(store.getState().tabs[0].saving).toBe(true)
    store.getState().edit(alpha, 'typed during save')
    await store.getState().onEvent(change(alpha, 'v2'))
    finish(docResponse(alpha, 'submitted', 'v2'))
    await saving
    expect(store.getState().tabs[0]).toMatchObject({
      text: 'typed during save', baseVersion: 'v2', dirty: true, externalChanged: false, saving: false,
    })
    expect(drafts.get(alpha)).toMatchObject({ text: 'typed during save', baseVersion: 'v2' })
  })

  it('remaps doc and subtree moves across open tabs, history, stars and unopened drafts', async () => {
    const backend = fakeBackend()
    const drafts = createDraftStore()
    const store = createWorkbenchStore(backend.client, drafts)
    await store.getState().bootstrap()
    await store.getState().openDoc(beta)
    await store.getState().openDoc(alpha)
    store.getState().edit(alpha, 'draft')
    store.getState().toggleStar(alpha)
    const next = 'default:folder/Renamed.md'
    backend.on('doc/rename', () => ({ tree: [rootNode(next)], doc: docResponse(next).doc, oldDocId: alpha, moved: true }))
    await store.getState().rename(fileTarget, 'Renamed.md')
    expect(store.getState().activeDocId).toBe(next)
    expect(store.getState().history).toEqual([next, beta, next])
    expect(store.getState().stars).toEqual([next])
    expect(store.getState().tabs[0]).toMatchObject({ id: next, document: { doc: { docId: next, name: 'Renamed.md' } }, text: 'draft' })
    expect(drafts.get(alpha)).toBeNull()
    expect(drafts.get(next)?.text).toBe('draft')

    const unopened = 'default:folder/nested/Draft.md'
    const sibling = 'default:folder-other/Keep.md'
    drafts.set(unopened, { baseVersion: 'v1', text: 'nested draft' })
    drafts.set(sibling, { baseVersion: 'v1', text: 'keep' })
    const newFolder = 'archive/folder'
    const moved = `default:${newFolder}/Renamed.md`
    backend.on('folder/move', () => ({
      tree: [rootNode(moved)], oldFolderPath: 'folder', folderPath: newFolder, moved: true,
      movedDocs: [{ oldDocId: next, newDocId: moved }],
    }))
    await store.getState().move({ rootId: 'default', folderPath: 'folder', name: 'folder' }, { rootId: 'default', folderPath: 'archive' })
    expect(store.getState().activeDocId).toBe(moved)
    expect(store.getState().history).toEqual([moved, beta, moved])
    expect(drafts.get(moved)?.text).toBe('draft')
    expect(drafts.get(unopened)).toBeNull()
    expect(drafts.get(`default:${newFolder}/nested/Draft.md`)?.text).toBe('nested draft')
    expect(drafts.get(sibling)?.text).toBe('keep')
  })

  it('removes deleted IDs from all navigation and focuses the next tab', async () => {
    const backend = fakeBackend()
    const drafts = createDraftStore()
    const store = createWorkbenchStore(backend.client, drafts)
    await store.getState().bootstrap()
    await store.getState().openDoc(beta)
    await store.getState().openDoc(alpha)
    store.getState().edit(alpha, 'to delete')
    backend.on('doc/delete', () => ({
      tree: [{ ...rootNode(), children: [rootNode().children[2]] }], deletedDocId: alpha, trashItem,
    }))
    await store.getState().remove(fileTarget)
    expect(store.getState().activeDocId).toBe(beta)
    expect(store.getState().history).toEqual([beta])
    expect(store.getState().tabs.map(tab => tab.id)).toEqual([beta])
    expect(drafts.get(alpha)).toBeNull()
  })

  it('shows a gentle toast and retains drafts when browser storage is unavailable', async () => {
    const drafts = createDraftStore(null)
    const store = createWorkbenchStore(fakeBackend().client, drafts)
    await store.getState().bootstrap()
    store.getState().edit(alpha, 'offline draft')
    expect(drafts.get(alpha)?.text).toBe('offline draft')
    expect(store.getState().toast?.message).toContain('草稿保留在当前页面')
  })
})

describe('draft races', () => {
  const next = 'default:folder/New.md'
  it('checks the implicit markdown suffix before renaming', async () => {
    const backend = fakeBackend()
    const drafts = createDraftStore()
    const store = createWorkbenchStore(backend.client, drafts)
    await store.getState().bootstrap()
    drafts.set(next, { text: 'existing', baseVersion: 'v1' })
    await expect(store.getState().rename(fileTarget, 'New')).rejects.toThrow('已有草稿')
    expect(backend.requests('doc/rename')).toHaveLength(0)
  })

  it('keeps both drafts when a collision arrives after rename starts', async () => {
    const backend = fakeBackend()
    const drafts = createDraftStore()
    const store = createWorkbenchStore(backend.client, drafts)
    await store.getState().bootstrap()
    store.getState().edit(alpha, 'source')
    backend.on('doc/rename', () => {
      createDraftStore().set(next, { text: 'destination', baseVersion: 'v1' })
      return { tree: [rootNode(next)], doc: docResponse(next).doc, oldDocId: alpha, moved: true }
    })
    await store.getState().rename(fileTarget, 'New')
    expect(createDraftStore().get(alpha)?.text).toBe('source')
    expect(createDraftStore().get(next)?.text).toBe('destination')
    expect(store.getState().toast?.message).toContain('保留')
    expect(store.getState().tabs[0]).toMatchObject({ id: next, text: 'source', dirty: true })
  })

  it('preserves a newer window draft through save and storage events', async () => {
    const backend = fakeBackend()
    const draftsA = createDraftStore(), draftsB = createDraftStore()
    const a = createWorkbenchStore(backend.client, draftsA)
    const b = createWorkbenchStore(backend.client, draftsB)
    await Promise.all([a.getState().bootstrap(), b.getState().bootstrap()])
    const key = draftsB.keyFor(alpha)
    const read = (session = draftsB) => JSON.parse(localStorage.getItem(session.keyFor(alpha))!)
    a.getState().edit(alpha, 'one')
    draftsA.flush()
    const first = read(draftsA)
    a.getState().edit(alpha, 'submitted')
    draftsA.flush()
    const submitted = read(draftsA)
    let finish!: (value: ReturnType<typeof docResponse>) => void
    backend.on('doc/save', () => new Promise(resolve => { finish = resolve }))
    const saving = a.getState().save(alpha)
    b.getState().edit(alpha, 'other draft')
    draftsB.flush()
    const other = read()
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: JSON.stringify(other) }))
    finish(docResponse(alpha, 'submitted', 'v2'))
    await saving
    expect(read()).toEqual(other)
    expect(first.ownerId).toBeTruthy()
    expect(submitted.ownerId).toBe(first.ownerId)
    expect(submitted.rev).toBeGreaterThan(first.rev)
    expect(other.ownerId).not.toBe(first.ownerId)
    expect(a.getState().toast?.message).toContain('窗口')
    expect(a.getState().tabs[0]).toMatchObject({ text: 'submitted', baseVersion: 'v2', dirty: false })
  })

  it('processes an external version queued during save without rebasing edits onto it', async () => {
    const backend = fakeBackend()
    const store = createWorkbenchStore(backend.client)
    await store.getState().bootstrap()
    store.getState().edit(alpha, 'sent')
    backend.on('doc/save', async () => {
      store.getState().edit(alpha, 'local')
      await store.getState().onEvent(change(alpha, 'external'))
      return docResponse(alpha, 'sent', 'saved')
    })
    await store.getState().save(alpha)
    expect(store.getState().tabs[0]).toMatchObject({ text: 'local', baseVersion: 'saved', externalChanged: true })
  })
})

it('uses new panel defaults and respects existing layout preferences', async () => {
  const store = createWorkbenchStore(fakeBackend().client)
  await store.getState().bootstrap()
  expect(store.getState().prefs).toMatchObject({ outlineOpen: false, sidebarWidth: 240, inspectorWidth: 240 })
  const old = createWorkbenchStore(fakeBackend({ outlineOpen: true, inspectorWidth: 350 }).client)
  await old.getState().bootstrap()
  expect(old.getState().prefs).toMatchObject({ outlineOpen: true, inspectorWidth: 350 })
})

it('announces an external version queued behind a clean save', async () => {
  const backend = fakeBackend()
  const store = createWorkbenchStore(backend.client)
  await store.getState().bootstrap()
  store.getState().edit(alpha, 'sent')
  backend.on('doc/save', async () => {
    backend.docs.set(alpha, docResponse(alpha, 'external', 'v3'))
    await store.getState().onEvent(change(alpha, 'v3'))
    return docResponse(alpha, 'sent', 'v2')
  })
  await store.getState().save(alpha)
  expect(store.getState().toast?.message).toContain('外部')
})

it('protects another window draft during snapshot restore', async () => {
  const backend = fakeBackend()
  const store = createWorkbenchStore(backend.client)
  await store.getState().bootstrap()
  store.getState().edit(alpha, 'mine')
  backend.on('doc/restore', () => {
    createDraftStore().set(alpha, { text: 'new revision', baseVersion: 'v1' })
    return docResponse(alpha, 'restored', 'v2')
  })
  await store.getState().restoreSnapshot(alpha, 'snapshot', 'v1', false)
  expect(createDraftStore().get(alpha)?.text).toBe('new revision')
  expect(store.getState().tabs[0]).toMatchObject({ text: 'restored', baseVersion: 'v2' })
})
