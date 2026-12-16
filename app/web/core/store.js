import { defaultRegistry } from '../parsers/registry.js'
import { createDraftStore } from './drafts.js'

function mergePrefs(workspace, patch) {
  const { docId, docPrefs, preferences, ...lists } = patch
  const next = { ...workspace, ...lists }
  if (preferences) next.preferences = { ...workspace.preferences, ...preferences }
  if (docPrefs) next.docPrefs = {
    ...workspace.docPrefs, [docId]: { ...workspace.docPrefs[docId], ...docPrefs },
  }
  return next
}

const toggle = (list = [], key) => list.includes(key) ? list.filter(x => x !== key) : [...list, key]
const sync = (dirty, changed) => changed ? 'changed' : dirty ? 'dirty' : 'synced'
const joinPath = (folder, name) => folder ? folder + '/' + name : name

function remapWorkspace(workspace, changes) {
  const id = key => changes.has(key) ? changes.get(key) : key
  const list = keys => [...new Set(keys.map(id).filter(Boolean))]
  const docPrefs = { ...workspace.docPrefs }
  for (const [old, next] of changes) {
    if (next && Object.hasOwn(docPrefs, old)) docPrefs[next] = docPrefs[old]
    delete docPrefs[old]
  }
  return { ...workspace, docPrefs, starredDocs: list(workspace.starredDocs),
    recentDocs: list(workspace.recentDocs),
    preferences: { ...workspace.preferences, lastDocId: id(workspace.preferences.lastDocId) } }
}

export function createStore({ api, drafts = createDraftStore(), parserRegistry = defaultRegistry }) {
  let state = {
    ready: false, loadingDoc: false, tree: [], docTypes: [],
    workspace: { roots: [], preferences: {}, starredDocs: [], recentDocs: [], docPrefs: {} },
    activeDocId: null, activeDoc: null, parsedDoc: null, viewMode: 'read', editorText: '',
    dirty: false, externalChanged: false, conflict: null, navFilter: 'all', treeQuery: '',
    busy: false, changingTree: false, syncState: 'synced', toast: null,
  }
  const listeners = new Set()
  function publish(patch) {
    state = { ...state, ...patch }
    for (const fn of listeners) fn(state)
  }
  const parse = (doc, text) => parserRegistry.get(doc.kind).parse(text, doc)
  let openSeq = 0, checkSeq = 0, controller
  const writes = new Map()
  const volatileDrafts = new Map()
  const readDraft = id => volatileDrafts.has(id) ? volatileDrafts.get(id) : drafts.get(id)

  // Optimistic local patches. A stale server snapshot must never undo a later click.
  let queue = Promise.resolve()
  let pendingPrefs, timer
  function enqueue(snapshot) {
    queue = queue.then(() => api.updatePrefs(snapshot)).catch(error => {
      publish({ toast: '偏好保存失败，' + error.message })
      return false
    })
    return queue
  }

  function flushPrefs() {
    if (!pendingPrefs) return
    clearTimeout(timer)
    const { preferences, resolve } = pendingPrefs
    pendingPrefs = null
    resolve(enqueue({ preferences }))
  }

  function updatePrefs(patch) {
    const snapshot = structuredClone(patch)
    let result
    // Coalesce adjacent global changes (e.g. dragging a sidebar). A document
    // change is an ordering boundary and must flush the previous batch first.
    if (snapshot.preferences && Object.keys(snapshot).length === 1) {
      if (!pendingPrefs) {
        let resolve
        const promise = new Promise(done => { resolve = done })
        pendingPrefs = { preferences: {}, promise, resolve }
      }
      Object.assign(pendingPrefs.preferences, snapshot.preferences)
      clearTimeout(timer)
      timer = setTimeout(flushPrefs, 50)
      result = pendingPrefs.promise
    } else {
      flushPrefs()
      result = enqueue(snapshot)
    }
    publish({ workspace: mergePrefs(state.workspace, snapshot) })
    return result
  }

  async function bootstrap() {
    const seq = openSeq
    try {
      const { workspace, tree, docTypes, defaultDocId } = await api.bootstrap()
      publish({ ready: true, workspace: { ...state.workspace, ...workspace }, tree, docTypes })
      if (defaultDocId && seq === openSeq) return openDoc(defaultDocId)
      return true
    } catch (error) {
      publish({ toast: error.message, syncState: 'error' })
      return false
    }
  }

  function closeDoc() {
    ++openSeq
    ++checkSeq
    controller?.abort()
    publish({ activeDocId: null, activeDoc: null, parsedDoc: null, editorText: '',
      busy: false, loadingDoc: false, dirty: false, externalChanged: false, conflict: null,
      syncState: 'synced', viewMode: 'read' })
  }

  async function openDoc(docId, { discardDraft = false } = {}) {
    if (state.changingTree) return false
    const seq = ++openSeq
    controller?.abort()
    controller = new AbortController()
    const { signal } = controller
    publish({ loadingDoc: true, toast: null })
    try {
      if (writes.has(docId)) await writes.get(docId).catch(() => {})
      if (signal.aborted) return false
      const { doc, docPrefs } = await api.readDoc(docId, { signal })
      if (seq !== openSeq) return false
      const draft = discardDraft ? null : readDraft(docId)
      const editorText = draft?.text ?? doc.text
      const dirty = editorText !== doc.text
      const externalChanged = dirty && draft.baseVersion !== doc.version
      const parsedDoc = parse(doc, editorText)
      // Only drop a draft after the replacement was successfully read and parsed.
      if (discardDraft || (draft && !dirty)) persist(doc, doc.text)
      const workspace = mergePrefs(state.workspace, {
        docId, docPrefs: { ...docPrefs, ...state.workspace.docPrefs[docId] },
      })
      publish({
        workspace, activeDocId: docId, activeDoc: doc, parsedDoc, editorText,
        dirty, externalChanged, loadingDoc: false, busy: false, syncState: sync(dirty, externalChanged),
        conflict: externalChanged ? { baseVersion: draft.baseVersion, currentVersion: doc.version } : null,
      })
      if (api.updatePrefs && seq === openSeq) updatePrefs({
        preferences: { lastDocId: docId },
        recentDocs: [docId, ...workspace.recentDocs.filter(id => id !== docId)].slice(0, 50),
      })
      return true
    } catch (error) {
      if (seq !== openSeq) return false
      publish({ loadingDoc: false, syncState: 'error', toast: error.message })
      return false
    }
  }

  function persist(doc, text, baseVersion = doc.version, writing = false) {
    const draft = !writing && text === doc.text ? null : { text, baseVersion, label: doc.name }
    const result = draft ? drafts.set(doc.docId, draft) : drafts.remove(doc.docId)
    if (result?.ok === false) {
      volatileDrafts.set(doc.docId, draft)
      return { toast: result.reason === 'quota' ?
        '本机存储空间不足，草稿仅在当前页面保留' : '本机草稿存储不可用' }
    }
    volatileDrafts.delete(doc.docId)
    return {}
  }

  function setEditorText(editorText) {
    const { activeDoc: doc, busy, externalChanged, conflict } = state
    if (!doc || doc.readOnly || editorText === state.editorText) return
    const dirty = editorText !== doc.text
    publish({
      editorText, dirty, parsedDoc: parse(doc, editorText),
      syncState: busy ? 'saving' : sync(dirty, externalChanged),
      ...persist(doc, editorText, conflict?.baseVersion, busy),
    })
  }

  async function saveDoc({ confirmEmpty = false, comparedVersion } = {}) {
    const { activeDoc: doc, editorText: text, conflict } = state
    if (!doc || doc.readOnly || state.busy || state.loadingDoc || state.changingTree) return false
    const { docId } = doc
    // A draft restored against a newer file keeps its original optimistic lock.
    const version = comparedVersion ?? conflict?.baseVersion ?? doc.version
    ++checkSeq
    const task = Promise.resolve().then(() => api.saveDoc({ docId, version, text, confirmEmpty }))
    writes.set(docId, task)
    publish({ busy: true, syncState: 'saving', toast: null })
    try {
      const { doc: saved } = await task
      if (state.activeDoc !== doc) {
        const draft = readDraft(docId)
        if (draft?.baseVersion === version) persist(saved, draft.text === text ? saved.text : draft.text)
        return true
      }
      // Edits made while the write was in flight now belong to the new version.
      const editorText = state.editorText === text ? saved.text : state.editorText
      const dirty = editorText !== saved.text
      publish({
        activeDoc: saved, editorText, parsedDoc: parse(saved, editorText), dirty,
        busy: false, externalChanged: false, conflict: null, syncState: sync(dirty, false),
        ...persist(saved, editorText),
      })
      return true
    } catch (error) {
      if (state.activeDoc === doc) {
        const changed = error.status === 409
        publish({
          busy: false, syncState: changed ? 'changed' : 'error', toast: error.message,
          externalChanged: changed || state.externalChanged,
          conflict: changed ? { ...error.details, baseVersion: version } : conflict,
        })
      }
      return false
    } finally {
      writes.delete(docId)
    }
  }

  async function checkExternalChange() {
    const doc = state.activeDoc
    if (!doc || state.busy || state.loadingDoc || state.changingTree) return false
    const seq = ++checkSeq
    try {
      const result = await api.checkDoc(doc.docId)
      if (seq !== checkSeq || state.activeDoc !== doc) return false
      const changed = result.exists === false || result.version !== doc.version || !!state.conflict
      publish({ externalChanged: changed, syncState: sync(state.dirty, changed) })
      return changed
    } catch (error) {
      if (seq === checkSeq && state.activeDoc === doc) publish({ toast: error.message, syncState: 'error' })
      return false
    }
  }

  function migrateDrafts(changes) {
    const removed = []
    let warning = ''
    for (const [old, next] of changes) {
      if (!next) {
        volatileDrafts.delete(old)
        removed.push(old)
        continue
      }
      const draft = readDraft(old)
      if (volatileDrafts.has(old)) {
        if (draft && !drafts.set(next, draft).ok) {
          volatileDrafts.set(next, { ...draft, docId: next })
          warning = '草稿仅在当前页面保留，请在关闭页面前保存'
        } else volatileDrafts.delete(next)
        volatileDrafts.delete(old)
        removed.push(old)
      } else if (draft && !drafts.move(old, next).ok) {
        volatileDrafts.set(next, { ...draft, docId: next })
        warning = '草稿迁移未能写入浏览器，请在关闭页面前保存'
      }
    }
    if (removed.length && !drafts.removeMany(removed).ok) warning = '浏览器未能清除旧草稿'
    return warning
  }

  async function openReplacement(tree) {
    const available = new Set()
    function visit(node) {
      if (node.docId) available.add(node.docId)
      else node.children?.forEach(visit)
    }
    tree.forEach(visit)
    for (const id of new Set([...state.workspace.recentDocs, ...available])) {
      if (!available.has(id)) continue
      const seq = openSeq + 1
      if (await openDoc(id) || openSeq !== seq) return
    }
  }

  // A trailing slash makes a subtree boundary explicit (A/ never matches AB/).
  async function changePath(oldKey, newKey, request) {
    if (state.changingTree || state.loadingDoc || writes.size) throw new Error('请等待当前操作完成')
    const folder = oldKey.endsWith('/')
    const affected = id => folder ? id?.startsWith(oldKey) : id === oldKey
    const translate = id => newKey && newKey + id.slice(oldKey.length)
    if (newKey && newKey !== oldKey) {
      const occupied = folder
        ? drafts.list().some(d => d.docId.startsWith(newKey)) ||
          [...volatileDrafts].some(([id, draft]) => draft && id.startsWith(newKey))
        : readDraft(newKey)
      if (occupied) throw new Error('目标路径已有草稿，请先处理该草稿')
    }
    ++checkSeq
    publish({ changingTree: true, toast: null })
    let result, replace = false
    try {
      flushPrefs()
      await queue
      result = await request()
      if (result.moved === false || oldKey === newKey) {
        publish({ tree: result.tree })
        return result
      }
      const changes = new Map()
      if (folder) {
        const w = state.workspace
        const ids = [...Object.keys(w.docPrefs), ...w.recentDocs, ...w.starredDocs,
          w.preferences.lastDocId, state.activeDocId, ...volatileDrafts.keys(), ...drafts.list().map(d => d.docId)]
        for (const id of ids) if (affected(id)) changes.set(id, translate(id))
        for (const { oldDocId, newDocId } of result.movedDocs ?? []) changes.set(oldDocId, newDocId)
        for (const id of result.deletedDocIds ?? []) changes.set(id, null)
      } else changes.set(oldKey, result.doc.docId)
      const warning = migrateDrafts(changes)
      const patch = { tree: result.tree, workspace: remapWorkspace(state.workspace, changes) }
      if (changes.has(state.activeDocId)) {
        const docId = changes.get(state.activeDocId)
        if (docId) {
          const relPath = docId.slice(docId.indexOf(':') + 1)
          // Keep the editor's original version for optimistic locking.
          patch.activeDocId = docId
          patch.activeDoc = { ...state.activeDoc, docId, relPath, name: relPath.split('/').at(-1) }
          // Refresh relative image URLs without replacing the editor's textarea.
          patch.parsedDoc = { ...state.parsedDoc }
        } else {
          closeDoc()
          replace = true
        }
      }
      if (warning) result.warning = warning
      publish(patch)
    } finally {
      publish({ changingTree: false })
    }
    if (replace) await openReplacement(result.tree)
    return result
  }

  function moveDoc(docId, targetFolder) {
    const root = docId.slice(0, docId.indexOf(':') + 1)
    const name = docId.slice(root.length).split('/').at(-1)
    return changePath(docId, root + joinPath(targetFolder, name), () => api.moveDoc(docId, targetFolder))
  }

  function changeFolder(rootId, path, next, request) {
    const prefix = folder => rootId + ':' + folder + '/'
    return changePath(prefix(path), next && prefix(next), request)
  }

  const actions = {
    bootstrap, openDoc, closeDoc, setEditorText, saveDoc, checkExternalChange, updatePrefs,
    moveDoc,
    renameFolder(rootId, path, name) {
      const next = path.slice(0, path.lastIndexOf('/') + 1) + name
      return changeFolder(rootId, path, next, () => api.renameFolder(rootId, path, name))
    },
    async moveFolder(rootId, path, target) {
      if (path === target || target.startsWith(path + '/')) throw new Error('不能将目录移动到自身或其子目录中。')
      return changeFolder(rootId, path, joinPath(target, path.split('/').at(-1)),
        () => api.moveFolder(rootId, path, target))
    },
    deleteFolder(rootId, path) {
      return changeFolder(rootId, path, null, () => api.deleteFolder(rootId, path))
    },
    hasDraft: id => !!readDraft(id),
    flushPreferences() { flushPrefs(); return queue },
    replaceTree({ tree, roots }) {
      publish({ tree, workspace: { ...state.workspace, roots: roots ?? state.workspace.roots } })
    },
    toggleStarDoc(docId = state.activeDocId) {
      if (docId) return updatePrefs({ starredDocs: toggle(state.workspace.starredDocs, docId) })
    },
    toggleStarSection(key, docId = state.activeDocId) {
      if (docId) return updatePrefs({ docId, docPrefs: { stars: toggle(state.workspace.docPrefs[docId]?.stars, key) } })
    },
    setViewMode(viewMode) { if (['read', 'split', 'edit'].includes(viewMode)) publish({ viewMode }) },
    setNavFilter(navFilter) { if (['all', 'starred', 'recent'].includes(navFilter)) publish({ navFilter }) },
    setTreeQuery(treeQuery) { publish({ treeQuery }) },
    setToast(toast) { publish({ toast }) },
  }
  return {
    getState: () => state, actions,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    dispatch(type, ...args) {
      if (!Object.hasOwn(actions, type)) throw new TypeError('未知操作 ' + type)
      return actions[type](...args)
    },
  }
}
