import { createContext, useContext } from 'react'
import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import { parseOutline } from '../features/outline/outlineParser'
import { extractAssetIds, formatBytes } from '../features/editor/imageUpload'
import { ApiError } from '../api/client'
import type { ApiClient } from '../api/client'
import type { Connection } from '../api/events'
import type {
  AssetItem, AssetSummary, Capabilities, DocType, DocumentDto, DocumentResult, Fields, FolderLocation, IndexedRoot, PrefsPatch,
  PostRoutes, RootNode, SearchQuery, SearchResult, Tag, TrashItem, TrashRestore, WorkspaceEvent,
} from '../types/api'
import type {
  ContentTarget, Cursor, InlineEdit, ModalState, Preferences, RailView, Tab, TreeTarget, ViewMode,
} from '../types/ui'
import { createDraftStore } from './drafts'
import type { Draft, DraftResult, DraftStore } from './drafts'

const defaults: Preferences = {
  theme: 'native', fontSize: 'md', contentWidth: 'comfortable',
  sidebarWidth: 240, inspectorWidth: 240, sidebarClosed: false, outlineOpen: false, inspectorTab: 'outline',
}
const initialCursor = { line: 1, column: 1 }
export const clampWidth = (panel: 'sidebar' | 'inspector', width: number) =>
  Math.round(Math.min(Math.max(width, panel === 'sidebar' ? 188 : 214), panel === 'sidebar' ? 480 : 520))

function oneOf<T extends string>(value: unknown, options: T[], fallback: T): T {
  return options.find(option => option === value) ?? fallback
}
function preferenceValues(fields: Fields): Preferences {
  return {
    theme: fields.theme === 'dark' ? 'graphite' : fields.theme === 'light' ? 'native' : oneOf(fields.theme, ['auto', 'native', 'paper', 'pro', 'graphite'], defaults.theme),
    fontSize: oneOf(fields.fontSize, ['sm', 'md', 'lg'], defaults.fontSize),
    contentWidth: oneOf(fields.contentWidth, ['narrow', 'comfortable', 'wide'], defaults.contentWidth),
    sidebarWidth: typeof fields.sidebarWidth === 'number' ? clampWidth('sidebar', fields.sidebarWidth) : defaults.sidebarWidth,
    inspectorWidth: typeof fields.inspectorWidth === 'number' ? clampWidth('inspector', fields.inspectorWidth) : defaults.inspectorWidth,
    sidebarClosed: typeof fields.sidebarClosed === 'boolean' ? fields.sidebarClosed : defaults.sidebarClosed,
    outlineOpen: typeof fields.outlineOpen === 'boolean' ? fields.outlineOpen : defaults.outlineOpen,
    inspectorTab: oneOf(fields.inspectorTab, ['outline', 'backlinks', 'info'], defaults.inspectorTab),
  }
}

export const errorMessage = (error: unknown) => error instanceof Error ? error.message : '操作失败，请重试'
export const joinPath = (parent: string, name: string) => parent ? `${parent}/${name}` : name
export const parentPath = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), 0))
export const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1)
export const idPath = (id: string) => id.slice(id.indexOf(':') + 1)
export const documentName = (tab: Tab) => tab.document?.doc.name ?? baseName(idPath(tab.id))

const emptyAssetSummary: AssetSummary = {
  totalCount: 0, totalBytes: 0, savedBytes: 0, referencedCount: 0,
  unreferencedCount: 0, unreferencedBytes: 0, trashedCount: 0, trashedBytes: 0, offlineRoots: false,
}
const loadingTab = (id: string): Tab => ({
  id, document: null, text: '', baseVersion: '', dirty: false, saving: false, externalChanged: false, cursor: initialCursor,
})

interface Workbench {
  api: ApiClient
  visibleLine: number
  setVisibleLine(line: number): void
  setDocPrefs(id: string, patch: Fields): void
  restoreSnapshot(id: string, snapshotId: string, version: string, confirmEmpty: boolean): Promise<void>
  ready: boolean
  startupError: string | null
  tauri: boolean
  roots: IndexedRoot[]
  tree: RootNode[]
  docTypes: DocType[]
  capabilities: Capabilities
  tags: Tag[]
  trash: TrashItem[]
  trashCount: number
  assets: AssetItem[]
  assetSummary: AssetSummary
  assetsLoading: boolean
  stars: string[]
  recent: string[]
  tabs: Tab[]
  activeDocId: string | null
  history: string[]
  historyIndex: number
  rail: RailView
  view: ViewMode
  modeById: Partial<Record<string, ViewMode>>
  prefs: Preferences
  modal: ModalState | null
  toast: { id: number; message: string } | null
  connection: Connection
  changingTree: boolean
  jump: ContentTarget | null
  treeFocus: FolderLocation | null
  compactPanel: 'sidebar' | 'inspector' | null
  bootstrap(): Promise<void>
  openDoc(id: string, line?: number): Promise<void>
  retryDoc(id: string): Promise<void>
  closeTab(id: string): void
  navigate(step: -1 | 1): void
  edit(id: string, text: string): void
  setCursor(id: string, cursor: Cursor): void
  jumpTo(id: string, line: number): void
  save(id: string, confirmEmpty?: boolean, comparedVersion?: string): Promise<boolean>
  setInline(id: string, inline?: InlineEdit): void
  commitText(id: string, source: string, next: string, message: string,
    options?: { inline?: InlineEdit; order?: Fields; confirmEmpty?: boolean }): Promise<boolean>
  reload(id: string, keepDraft?: boolean): Promise<void>
  onEvent(event: WorkspaceEvent): Promise<void>
  setConnection(connection: Connection): void
  setRail(rail: RailView): void
  focusFolder(folder: FolderLocation): void
  togglePanel(panel: 'sidebar' | 'inspector'): void
  assetUrl(id: string, path: string): string
  assetRawUrl(assetId: string, trashed?: boolean): string
  readImage(id: string, path: string): Promise<string>
  readDisk(id: string, signal: AbortSignal): Promise<DocumentResult>
  useDiskVersion(id: string, result: DocumentResult): void
  setView(view: ViewMode): void
  setModal(modal: ModalState | null): void
  notify(message: string): void
  clearToast(id: number): void
  setPrefs(patch: Partial<Preferences>): void
  toggleStar(id: string): void
  search(query: SearchQuery, signal?: AbortSignal): Promise<SearchResult>
  refreshTrash(): Promise<void>
  refreshAssets(): Promise<void>
  trashAssets(ids: string[], force?: boolean): Promise<void>
  restoreAssets(ids: string[]): Promise<void>
  deleteAssets(ids: string[]): Promise<void>
  cleanupAssets(mode: 'trash_unreferenced' | 'empty_trash'): Promise<void>
  refreshBacklinks(id: string): Promise<void>
  resolveLink(id: string, target: string): Promise<void>
  mount(path: string, name: string, readOnly: boolean): Promise<void>
  updateRoot(patch: PostRoutes['roots/update'][0]): Promise<void>
  unmount(rootId: string): Promise<void>
  pickFolder(): Promise<string | null>
  reveal(target: TreeTarget): Promise<void>
  create(target: FolderLocation, name: string, folder: boolean): Promise<void>
  rename(target: TreeTarget, name: string): Promise<void>
  move(target: TreeTarget, folder: FolderLocation): Promise<void>
  remove(target: TreeTarget): Promise<void>
  restoreTrash(request: TrashRestore): Promise<void>
  purgeTrash(id?: string): Promise<void>
}

export function createWorkbenchStore(api: ApiClient, drafts: DraftStore = createDraftStore(), tauri = false) {
  const store = createStore<Workbench>((set, get) => {
    let boot: Promise<void> | undefined
    let refreshTimer: ReturnType<typeof setTimeout> | undefined
    let workspaceRevision = 0
    let sequence = 0
    let notifiedDraft = false
    let prefsTimer: ReturnType<typeof setTimeout> | undefined
    let pendingPrefs: PrefsPatch = {}
    let prefsQueue = Promise.resolve()
    const requests = new Map<string, symbol>()
    const reloadRequests = new Map<string, symbol>()
    const backlinksRequests = new Map<string, symbol>()
    const pendingEvents = new Map<string, WorkspaceEvent>()
    const deferredEvents: WorkspaceEvent[] = []

    const compact = () => globalThis.matchMedia?.('(max-width: 760px)').matches ?? false
    const activeDraftAssetIds = () => {
      const ids = new Set<string>()
      for (const tab of get().tabs) {
        if (tab.dirty) for (const id of extractAssetIds(tab.text)) ids.add(id)
      }
      for (const draft of drafts.list()) {
        for (const id of extractAssetIds(draft.text)) ids.add(id)
      }
      return [...ids]
    }
    const find = (id: string) => get().tabs.find(tab => tab.id === id)
    const updateTab = (id: string, patch: Partial<Tab>) =>
      set(state => ({ tabs: state.tabs.map(tab => tab.id === id ? { ...tab, ...patch } : tab) }))

    function warnDraft(result: DraftResult) {
      if (result === 'stored' || notifiedDraft) return
      notifiedDraft = true
      get().notify(result === 'quota' ? '浏览器草稿空间已满。草稿保留在当前页面，请及时保存。' :
        '浏览器草稿存储不可用。草稿保留在当前页面，请及时保存。')
    }
    // If the server moved a file but a concurrent draft occupies its new
    // key, keep edits under the old key until this tab is saved or discarded.
    const retainedKeys = new Map<string, string>()
    const draftKey = (id: string) => retainedKeys.get(id) ?? id
    function submittedDraft(tab: Tab) {
      const draft = drafts.get(draftKey(tab.id))
      return draft?.text === tab.text ? draft : null
    }
    function persistDraft(tab: Tab, previous?: Draft | null, afterWrite = false) {
      const key = draftKey(tab.id)
      if (!tab.dirty) {
        warnDraft(drafts.clearSaved(key, tab.text, previous))
        retainedKeys.delete(tab.id)
        return
      }
      const latest = afterWrite ? drafts.get(key) : null
      if (latest && latest.ownerId !== drafts.windowId && latest.text !== tab.text) {
        get().notify('另一窗口的草稿已保留，当前编辑仍在本页，请及时保存。')
        return
      }
      warnDraft(drafts.set(key, { baseVersion: tab.baseVersion, text: tab.text, label: documentName(tab) }))
    }
    function fromDocument(result: DocumentResult, tab: Tab, draft = drafts.get(draftKey(tab.id))): Tab {
      const dirty = draft !== null && draft.text !== result.doc.text
      return {
        ...tab, pendingOrder: undefined, document: result, text: dirty ? draft.text : result.doc.text,
        baseVersion: dirty ? draft.baseVersion : result.doc.version,
        dirty, externalChanged: dirty && draft.baseVersion !== result.doc.version, error: undefined,
      }
    }

    function flushPrefs() {
      clearTimeout(prefsTimer)
      const patch = pendingPrefs
      pendingPrefs = {}
      if (Object.keys(patch).length) {
        prefsQueue = prefsQueue.then(async () => {
          try { await api.post('prefs/update', patch) }
          catch (error) { get().notify(errorMessage(error)) }
        })
      }
      return prefsQueue
    }
    function queuePrefs(patch: PrefsPatch) {
      pendingPrefs = { ...pendingPrefs, ...patch, preferences: { ...pendingPrefs.preferences, ...patch.preferences } }
      clearTimeout(prefsTimer)
      prefsTimer = setTimeout(() => { if (!get().changingTree) void flushPrefs() }, 120)
    }
    function navigationPrefs() {
      const { tabs, activeDocId, recent } = get()
      queuePrefs({ preferences: { openTabs: tabs.map(tab => tab.id), lastDocId: activeDocId }, recentDocs: recent })
    }

    async function load(id: string) {
      if (requests.has(id)) return
      const roots = get().roots
      const request = Symbol()
      requests.set(id, request)
      try {
        const result = await api.read(id)
        const tab = find(id)
        if (requests.get(id) !== request || !tab || tab.document) return
        if (roots !== get().roots) {
          const root = get().roots.find(item => item.id === result.doc.rootId)
          if (root) result.doc = { ...result.doc, rootName: root.name, readOnly: root.readOnly }
        }
        updateTab(id, fromDocument(result, tab))
      } catch (error) {
        if (requests.get(id) === request && find(id)) updateTab(id, { error: errorMessage(error) })
      } finally {
        if (requests.get(id) === request) {
          requests.delete(id)
          const event = pendingEvents.get(id)
          pendingEvents.delete(id)
          if (event) void get().onEvent(event)
        }
      }
    }
    function visit(id: string) {
      const { history, historyIndex, recent, modeById } = get()
      const next = history[historyIndex] === id ? history : [...history.slice(0, historyIndex + 1), id]
      set({
        activeDocId: id, treeFocus: null, history: next, historyIndex: next === history ? historyIndex : next.length - 1,
        recent: [id, ...recent.filter(docId => docId !== id)].slice(0, 40), view: modeById[id] ?? 'read',
      })
    }

    function remap(translate: (id: string) => string | null, preserveDrafts = false, movedDoc?: DocumentDto) {
      const state = get()
      const { tabs, activeDocId, history, historyIndex, modeById, recent, stars, jump } = state
      const draftList = drafts.list()
      for (const draft of draftList) {
        const nextId = translate(draft.docId)
        if (nextId === draft.docId) continue
        if (nextId) {
          const result = drafts.move(draft.docId, nextId)
          if (typeof result === 'object') {
            if (find(draft.docId)?.dirty) retainedKeys.set(nextId, draft.docId)
            get().notify('文件已移动，目标已有草稿。两份草稿均已保留，当前编辑仍在原路径下。')
          } else warnDraft(result)
        } else if (!preserveDrafts && draft.ownerId === drafts.windowId) {
          warnDraft(drafts.clearSaved(draft.docId, draft.text, draft))
        }
      }
      const updated: Tab[] = []
      const ids = new Set<string>()
      for (const tab of tabs) {
        const id = translate(tab.id)
        if (id !== tab.id) {
          requests.delete(tab.id)
          reloadRequests.delete(tab.id)
          backlinksRequests.delete(tab.id)
          pendingEvents.delete(tab.id)
        }
        if (!id || ids.has(id)) continue
        ids.add(id)
        if (id === tab.id) {
          updated.push(tab)
          continue
        }
        const relPath = idPath(id)
        const document = tab.document && {
          ...tab.document,
          doc: movedDoc?.docId === id ? movedDoc : { ...tab.document.doc, docId: id, relPath, name: baseName(relPath) },
        }
        const updatedTab = { ...tab, id, document, error: undefined }
        if (document && movedDoc?.docId === id && tab.dirty) {
          updated.push({ ...updatedTab, externalChanged: tab.baseVersion !== document.doc.version })
        } else updated.push(document && movedDoc?.docId === id ? fromDocument(document, updatedTab) : updatedTab)
      }
      let active = activeDocId ? translate(activeDocId) : null
      if (!active && activeDocId) {
        const position = tabs.findIndex(tab => tab.id === activeDocId)
        active = tabs.slice(position + 1).map(tab => translate(tab.id)).find(Boolean)
          ?? tabs.slice(0, position).reverse().map(tab => translate(tab.id)).find(Boolean) ?? null
      }
      const trail: string[] = []
      let index = -1
      for (const [i, id] of history.entries()) {
        const next = translate(id)
        if (next && trail.at(-1) !== next) trail.push(next)
        if (i <= historyIndex) index = trail.length - 1
      }
      if (active && trail[index] !== active) {
        if (trail[index + 1] === active) index++
        else { trail.splice(index + 1, 0, active); index++ }
      }
      const modes: Workbench['modeById'] = {}
      Object.entries(modeById).forEach(([id, mode]) => {
        const next = translate(id)
        if (next) modes[next] = mode
      })
      const remapList = (list: string[]) => [...new Set(list.map(translate).filter(id => id !== null))]
      const jumpId = jump && translate(jump.docId)
      set({
        tabs: updated, activeDocId: active, history: trail, historyIndex: index, modeById: modes,
        view: (active && modes[active]) || 'read', stars: remapList(stars), recent: remapList(recent),
        jump: jumpId && jump ? { ...jump, docId: jumpId } : null,
      })
      if (active && !find(active)?.document) void load(active)
    }

    function changePaths(from: string, to: string | null, subtree: boolean, movedDoc?: DocumentDto) {
      remap(id => (subtree ? id.startsWith(from) : id === from) ? to && to + id.slice(from.length) : id, false, movedDoc)
      navigationPrefs()
      queuePrefs({ starredDocs: get().stars })
    }
    function confirmDestination(from: string, to: string, subtree: boolean) {
      if (from === to) return
      if (drafts.list().some(item => subtree ? item.docId.startsWith(to) : item.docId === to)) {
        throw new Error('目标路径已有草稿，请先处理该草稿')
      }
    }
    function writable(rootId: string) {
      const root = get().tree.find(item => item.id === rootId)
      if (!root?.exists || root.readOnly) throw new Error('挂载目录只读或离线')
    }
    function syncRoots(roots: IndexedRoot[], tree: RootNode[]) {
      set(state => ({ roots, tree, tabs: state.tabs.map(tab => {
        const document = tab.document
        if (!document) return tab
        const doc = document.doc
        const root = roots.find(item => item.id === doc.rootId)
        if (!root || (doc.rootName === root.name && doc.readOnly === root.readOnly)) return tab
        return { ...tab, document: { ...document, doc: { ...doc, rootName: root.name, readOnly: root.readOnly } } }
      }) }))
    }
    async function changeTree(action: () => Promise<void>) {
      if (get().changingTree || get().tabs.some(tab => tab.saving)) throw new Error('请等待当前文件操作完成')
      set({ changingTree: true })
      workspaceRevision++
      try {
        await flushPrefs()
        await action()
      } finally {
        workspaceRevision++
        set({ changingTree: false })
        void flushPrefs()
        for (const event of deferredEvents.splice(0)) void get().onEvent(event)
        scheduleRefresh()
      }
    }
    function scheduleRefresh() {
      clearTimeout(refreshTimer)
      refreshTimer = setTimeout(() => { void refreshWorkspace() }, 110)
    }
    async function refreshWorkspace() {
      if (get().changingTree) return
      const revision = ++workspaceRevision
      try {
        const [result, tags, trash] = await Promise.all([
          api.post('tree', {}), api.post('tags', {}), api.post('trash/list', {}),
        ])
        if (revision !== workspaceRevision) return
        syncRoots(result.roots, result.tree)
        set({ tags: tags.tags, trash: trash.items, trashCount: trash.items.length })
        const active = get().activeDocId
        if (active && find(active)?.document) await get().refreshBacklinks(active)
        if (get().rail === 'assets') await get().refreshAssets()
      } catch (error) {
        if (get().connection === 'online') get().notify(errorMessage(error))
      }
    }

    const queuedSaves = new Set<string>()
    function finishWrite(id: string) {
      const event = pendingEvents.get(id)
      pendingEvents.delete(id)
      if (event) void get().onEvent(event)
      if (queuedSaves.delete(id) && !find(id)?.externalChanged) void get().save(id)
    }

    return {
      api, visibleLine: 1,
      setVisibleLine(line) { if (get().visibleLine !== line) set({ visibleLine: line }) },
      setDocPrefs(id, patch) {
        const current = find(id)?.document
        if (!current) return
        updateTab(id, { document: { ...current, docPrefs: { ...current.docPrefs, ...patch } } })
        prefsQueue = prefsQueue.then(async () => {
          try { await api.post('prefs/update', { docId: id, docPrefs: patch }) }
          catch (error) { get().notify(errorMessage(error)) }
        })
      },
      async restoreSnapshot(id, snapshotId, version, confirmEmpty) {
        const tab = find(id)
        if (!tab?.document || tab.document.doc.readOnly || tab.saving || get().changingTree)
          throw new Error('当前无法恢复快照')
        const submitted = submittedDraft(tab)
        updateTab(id, { saving: true })
        try {
          const saved = await api.post('doc/restore', { docId: id, snapshotId, version, confirmEmpty })
          const current = find(id)!
          const text = current.text === tab.text ? saved.doc.text : current.text
          const next = { ...current, document: saved, text, baseVersion: saved.doc.version,
            dirty: text !== saved.doc.text, externalChanged: false, saving: false }
          updateTab(id, next)
          persistDraft(next, submitted, true)
          scheduleRefresh()
        } catch (error) {
          updateTab(id, { saving: false })
          throw error
        } finally { finishWrite(id) }
      },
      ready: false, startupError: null, tauri, roots: [], tree: [], docTypes: [],
      capabilities: { nativePicker: false, revealInFinder: false },
      tags: [], trash: [], trashCount: 0, assets: [], assetSummary: emptyAssetSummary, assetsLoading: false, stars: [], recent: [], tabs: [],
      activeDocId: null, history: [], historyIndex: -1, rail: 'files', view: 'read', modeById: {},
      prefs: defaults, modal: null, toast: null, connection: 'offline', changingTree: false, jump: null, treeFocus: null, compactPanel: null,
      bootstrap() {
        if (boot) return boot
        set({ startupError: null })
        boot = (async () => {
          try {
            const { workspace, tree, docTypes, tags, trashCount, assetSummary, defaultDocId, capabilities } = await api.post('bootstrap', {})
            const p = workspace.preferences
            const available = new Set<string>()
            const visitNode = (node: RootNode | RootNode['children'][number]) => {
              if (node.type === 'file') available.add(node.docId)
              else node.children.forEach(visitNode)
            }
            tree.forEach(visitNode)
            const stored = Array.isArray(p.openTabs) ? p.openTabs.filter((id): id is string => typeof id === 'string' && available.has(id)) : null
            const active = typeof p.lastDocId === 'string' && available.has(p.lastDocId) ? p.lastDocId :
              stored?.at(0) ?? (stored?.length === 0 && p.lastDocId === null ? null : defaultDocId)
            const tabs = [...new Set([...(stored ?? []), ...(active ? [active] : [])])].map(loadingTab)
            set({
              tree, docTypes, tags, trashCount, assetSummary: assetSummary ?? emptyAssetSummary, capabilities, ready: true, roots: workspace.roots,
              prefs: preferenceValues(p), stars: workspace.starredDocs, recent: workspace.recentDocs,
              tabs, activeDocId: active, history: active ? [active] : [], historyIndex: active ? 0 : -1,
            })
            if (active) await load(active)
          } catch (error) { set({ startupError: errorMessage(error) }) }
        })().finally(() => { boot = undefined })
        return boot
      },
      async openDoc(id, line) {
        if (!find(id)) set(state => ({ tabs: [...state.tabs, loadingTab(id)] }))
        visit(id)
        if (get().compactPanel === 'sidebar') set({ compactPanel: null })
        if (line) get().jumpTo(id, line)
        navigationPrefs()
        if (!find(id)?.document) await load(id)
        else void get().refreshBacklinks(id)
      },
      retryDoc: load,
      closeTab(id) {
        const { tabs, activeDocId } = get()
        const position = tabs.findIndex(tab => tab.id === id)
        if (position < 0) return
        if (tabs[position].saving) { get().notify('正在保存，请稍候'); return }
        if (tabs[position].inline) { get().notify('请先保存或取消段落编辑'); return }
        requests.delete(id)
        reloadRequests.delete(id)
        backlinksRequests.delete(id)
        pendingEvents.delete(id)
        set({ tabs: tabs.filter(tab => tab.id !== id) })
        if (activeDocId === id) {
          const adjacent = tabs[position + 1] ?? tabs[position - 1]
          if (adjacent) void get().openDoc(adjacent.id)
          else set({ activeDocId: null, view: 'read' })
        }
        navigationPrefs()
      },
      navigate(step) {
        const { history, historyIndex, activeDocId, modeById, recent } = get()
        const index = historyIndex + (activeDocId === null && step === -1 ? 0 : step)
        const id = history[index]
        if (!id || (!activeDocId && step === 1)) return
        if (!find(id)) set(state => ({ tabs: [...state.tabs, loadingTab(id)] }))
        set({ activeDocId: id, treeFocus: null, historyIndex: index, view: modeById[id] ?? 'read', recent: [id, ...recent.filter(item => item !== id)].slice(0, 40) })
        navigationPrefs()
        if (!find(id)?.document) void load(id)
        else void get().refreshBacklinks(id)
      },
      edit(id, text) {
        const tab = find(id)
        if (!tab?.document || tab.document.doc.readOnly) return
        const { doc } = tab.document
        const dirty = text !== doc.text
        const next = { ...tab, text, dirty, baseVersion: dirty ? tab.baseVersion : doc.version,
          pendingOrder: dirty ? tab.pendingOrder : undefined }
        updateTab(id, next)
        persistDraft(next, dirty ? null : submittedDraft(tab))
      },
      setCursor(id, cursor) {
        const old = find(id)?.cursor
        if (old && (old.line !== cursor.line || old.column !== cursor.column)) updateTab(id, { cursor })
      },
      jumpTo: (id, line) => set({ visibleLine: line, jump: { docId: id, line, sequence: ++sequence } }),
      setInline(id, inline) {
        updateTab(id, { inline })
        if (!inline) finishWrite(id)
      },
      async commitText(id, source, next, message, options = {}) {
        const tab = find(id)
        if (!tab?.document || tab.document.doc.readOnly || tab.externalChanged || tab.saving ||
          get().changingTree || tab.text !== source || tab.inline !== options.inline) {
          get().notify('文档状态已变化，请检查正文后重试')
          return false
        }
        if (options.inline) updateTab(id, { inline: undefined })
        if (next === source) { finishWrite(id); return false }
        get().edit(id, next)
        if (!find(id)?.dirty) {
          if (options.order) get().setDocPrefs(id, options.order)
          finishWrite(id)
          return false
        }
        if (options.order) updateTab(id, { pendingOrder: options.order })
        const saved = await get().save(id, options.confirmEmpty)
        if (saved && !find(id)?.externalChanged) get().notify(message)
        return saved
      },
      async save(id, confirmEmpty, comparedVersion) {
        const tab = find(id)
        if (!tab?.document || tab.document.doc.readOnly) return false
        if (tab.saving) { queuedSaves.add(id); return false }
        if (!tab.dirty) return false
        if (get().changingTree) { get().notify('请等待当前文件操作完成'); return false }
        if (!tab.text.trim() && tab.document.doc.text.trim() && !confirmEmpty) { get().setModal({ type: 'save-empty', docId: id }); return false }
        const submitted = submittedDraft(tab)
        updateTab(id, { saving: true, error: undefined })
        try {
          const saved = await api.post('doc/save', { docId: id, text: tab.text, version: comparedVersion ?? tab.baseVersion, confirmEmpty })
          if (saved.doc.docId !== id || saved.doc.text.replace(/\r\n?/g, '\n') !== tab.text.replace(/\r\n?/g, '\n')) {
            throw new Error('保存结果与提交内容不一致，请检查磁盘版本。草稿已保留。')
          }
          const current = find(id)
          if (!current) return false
          const text = current.text === tab.text ? saved.doc.text : current.text
          const next = {
            ...current, document: { ...saved, docPrefs: { ...saved.docPrefs, ...current.document?.docPrefs } }, text, dirty: text !== saved.doc.text,
            baseVersion: saved.doc.version, externalChanged: false, saving: false, pendingOrder: undefined,
          }
          updateTab(id, next)
          persistDraft(next, submitted, true)
          if (tab.pendingOrder) get().setDocPrefs(id, tab.pendingOrder)
          scheduleRefresh()
          return true
        } catch (error) {
          const conflict = error instanceof ApiError && error.isConflict
          updateTab(id, { saving: false, ...(conflict ? { externalChanged: true } : {}) })
          get().notify(conflict ? '磁盘版本已变更，草稿已保留，请对比差异。' : errorMessage(error))
          return false
        } finally { finishWrite(id) }
      },
      async reload(id, keepDraft = true) {
        const start = find(id)
        if (!start || start.saving) return
        const request = Symbol()
        reloadRequests.set(id, request)
        try {
          const result = await api.read(id)
          const tab = find(id)
          if (reloadRequests.get(id) !== request || !tab || tab.saving || tab.document?.doc !== start.document?.doc) return
          // Explicit discard only applies to the draft that the user confirmed.
          const discard = !keepDraft && tab.text === start.text
          if (discard) {
            warnDraft(drafts.clearSaved(draftKey(id), start.text))
            retainedKeys.delete(id)
          }
          if (!discard && tab.dirty) {
            updateTab(id, { document: result, externalChanged: tab.baseVersion !== result.doc.version })
          } else updateTab(id, fromDocument(result, tab, null))
        } catch (error) {
          if (reloadRequests.get(id) === request) get().notify(errorMessage(error))
        } finally {
          if (reloadRequests.get(id) === request) reloadRequests.delete(id)
        }
      },
      async onEvent(event) {
        if (event.type === 'heartbeat') return
        if (get().changingTree) { deferredEvents.push(event); return }
        scheduleRefresh()
        if (event.type === 'tree_changed') return
        const { docId } = event
        const tab = find(docId)
        if (!tab) {
          if (event.type === 'doc_deleted' && get().history.includes(docId)) {
            remap(id => id === docId ? null : id, true)
            navigationPrefs()
          }
          return
        }
        if (tab.saving || tab.inline || requests.has(docId)) { pendingEvents.set(docId, event); return }
        if (event.type === 'doc_deleted') {
          if (tab.dirty) get().notify('文件已从磁盘移除，草稿已保留。')
          remap(id => id === docId ? null : id, true)
          navigationPrefs()
          return
        }
        if (tab.document?.doc.version === event.version && !tab.externalChanged) return
        if (tab.dirty) {
          updateTab(docId, { externalChanged: true })
          return
        }
        get().notify('检测到外部变更，正在重新加载文档。')
        await get().reload(docId)
      },
      setConnection(connection) {
        const previous = get().connection
        set({ connection })
        if (connection === 'online' && previous === 'reconnecting') {
          scheduleRefresh()
          for (const tab of get().tabs) {
            if (tab.saving) continue
            void api.post('doc/check', { docId: tab.id }).then(result => {
              if (find(tab.id)?.document !== tab.document) return
              if (!result.exists) void get().onEvent({ type: 'doc_deleted', docId: tab.id, rootId: tab.id.split(':')[0] })
              else if (tab.document?.doc.version !== result.version) {
                void get().onEvent({ type: 'doc_changed', docId: tab.id, rootId: tab.id.split(':')[0], version: result.version, mtimeMs: result.mtimeMs })
              }
            }).catch(error => get().notify(errorMessage(error)))
          }
        }
      },
      setRail(rail) {
        if (compact()) set({ compactPanel: 'sidebar' })
        else if (get().prefs.sidebarClosed) get().setPrefs({ sidebarClosed: false })
        set({ rail })
        if (rail === 'trash') void get().refreshTrash().catch(error => get().notify(errorMessage(error)))
        if (rail === 'assets') void get().refreshAssets().catch(error => get().notify(errorMessage(error)))
      },
      focusFolder(treeFocus) { get().setRail('files'); set({ treeFocus: { ...treeFocus } }) },
      togglePanel(panel) {
        if (compact()) set(state => ({ compactPanel: state.compactPanel === panel ? null : panel }))
        else if (panel === 'sidebar') get().setPrefs({ sidebarClosed: !get().prefs.sidebarClosed })
        else get().setPrefs({ outlineOpen: !get().prefs.outlineOpen })
      },
      assetUrl: api.assetUrl,
      assetRawUrl: api.assetRawUrl,
      async readImage(id, path) { return (await api.readImage(id, path)).image },
      readDisk: api.read,
      useDiskVersion(id, result) {
        const tab = find(id)
        if (!tab?.dirty || tab.saving || tab.document?.doc.readOnly || result.doc.docId !== id || result.doc.readOnly) return
        const next = {
          ...tab, document: result, baseVersion: result.doc.version,
          dirty: tab.text !== result.doc.text, externalChanged: false,
        }
        updateTab(id, next)
        persistDraft(next)
      },
      setView(view) {
        const id = get().activeDocId
        if (id) set(state => ({ view, modeById: { ...state.modeById, [id]: view } }))
      },
      setModal: modal => set({ modal }),
      notify: message => set({ toast: { id: ++sequence, message } }),
      clearToast: id => { if (get().toast?.id === id) set({ toast: null }) },
      setPrefs(patch) {
        set(state => ({ prefs: { ...state.prefs, ...patch } }))
        queuePrefs({ preferences: patch })
      },
      toggleStar(id) {
        const stars = get().stars
        const next = stars.includes(id) ? stars.filter(star => star !== id) : [...stars, id]
        set({ stars: next })
        queuePrefs({ starredDocs: next })
      },
      search: (query, signal) => api.post('search', query, signal),
      async refreshTrash() {
        const revision = workspaceRevision
        const { items } = await api.post('trash/list', {})
        if (revision === workspaceRevision) set({ trash: items, trashCount: items.length })
      },
      async refreshAssets() {
        set({ assetsLoading: true })
        try {
          const { items, summary } = await api.post('assets/list', {})
          set({ assets: items, assetSummary: summary })
        } finally {
          set({ assetsLoading: false })
        }
      },
      async trashAssets(ids, force = false) {
        const res = await api.post('assets/trash', { ids, force })
        set({ assetSummary: res.summary })
        await get().refreshAssets()
        get().notify(res.affectedCount ? `已将 ${res.affectedCount} 张图片移入图片回收站` : '没有可移入的图片')
      },
      async restoreAssets(ids) {
        const res = await api.post('assets/restore', { ids })
        set({ assetSummary: res.summary })
        await get().refreshAssets()
        get().notify(res.affectedCount ? `已恢复 ${res.affectedCount} 张图片` : '没有可恢复的图片')
      },
      async deleteAssets(ids) {
        const res = await api.post('assets/delete', { ids })
        set({ assetSummary: res.summary })
        await get().refreshAssets()
        if (res.affectedCount) {
          get().notify(`已彻底删除 ${res.affectedCount} 张图片，释放 ${formatBytes(res.freedBytes ?? 0)}`)
        }
      },
      async cleanupAssets(mode) {
        const excludeIds = mode === 'trash_unreferenced' ? activeDraftAssetIds() : undefined
        const res = await api.post('assets/cleanup', excludeIds?.length ? { mode, excludeIds } : { mode })
        set({ assetSummary: res.summary })
        await get().refreshAssets()
        if (mode === 'trash_unreferenced') {
          get().notify(res.affectedCount
            ? `已将 ${res.affectedCount} 张未引用图片移入回收站（${formatBytes(res.freedBytes ?? 0)}）`
            : '当前没有可清理的未引用图片')
        } else {
          get().notify(res.affectedCount
            ? `已清空图片回收站，共删除 ${res.affectedCount} 张，释放 ${formatBytes(res.freedBytes ?? 0)}`
            : '图片回收站已为空')
        }
      },
      async refreshBacklinks(id) {
        const document = find(id)?.document
        if (!document) return
        const request = Symbol()
        backlinksRequests.set(id, request)
        try {
          const { backlinks } = await api.post('doc/backlinks', { docId: id })
          const current = find(id)?.document
          if (backlinksRequests.get(id) !== request || current?.doc !== document.doc) return
          updateTab(id, { document: { ...current, backlinks } })
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 404)) get().notify(errorMessage(error))
        } finally {
          if (backlinksRequests.get(id) === request) backlinksRequests.delete(id)
        }
      },
      async resolveLink(id, target) {
        try {
          const result = await api.post('doc/resolve-link', { target, fromDocId: id })
          if (get().activeDocId !== id) return
          const [name, section] = target.split('#')
          const destination = name ? result.resolvedDocId : id
          if (destination) {
            await get().openDoc(destination)
            const tab = find(destination)
            if (section && tab?.document) {
              const heading = parseOutline(tab.text, tab.document.doc.kind).find(s => s.text === section)
              if (heading) get().jumpTo(destination, heading.line)
            }
          } else if (result.candidates.length) get().notify('有多个同名文档，请通过搜索选择。')
          else {
            const doc = find(id)?.document?.doc
            if (!doc || doc.readOnly) get().notify('找不到链接指向的文档')
            else get().setModal({ type: 'create', target: { rootId: doc.rootId, folderPath: parentPath(doc.relPath),
              name: baseName(name) }, suggestedName: baseName(name) })
          }
        } catch (error) { get().notify(errorMessage(error)) }
      },
      async mount(path, name, readOnly) {
        await changeTree(async () => {
          const { roots, tree } = await api.post('roots/add', { path, name: name || undefined, readOnly })
          set({ roots, tree })
          get().setRail('files')
        })
      },
      async updateRoot(patch) {
        await changeTree(async () => {
          const { roots, tree } = await api.updateRoot(patch)
          syncRoots(roots, tree)
        })
      },
      async unmount(rootId) {
        await changeTree(async () => {
          set(await api.post('roots/remove', { rootId }))
          remap(id => id.startsWith(`${rootId}:`) ? null : id, true)
          navigationPrefs()
          queuePrefs({ starredDocs: get().stars })
        })
      },
      async pickFolder() { return (await api.post('dialog/pick-folder', {})).path },
      async reveal(target) {
        await api.post('system/reveal', target.docId ? { docId: target.docId } :
          { rootId: target.rootId, folderPath: target.folderPath })
      },
      async create(target, name, folder) {
        writable(target.rootId)
        await changeTree(async () => {
          if (folder) {
            const { tree } = await api.post('doc/folder', { rootId: target.rootId, parentPath: target.folderPath, name })
            set({ tree, treeFocus: { rootId: target.rootId, folderPath: target.folderPath } })
          } else {
            const { doc, tree } = await api.post('doc/create', { rootId: target.rootId, folderPath: target.folderPath, name })
            set({ tree })
            await get().openDoc(doc.docId)
            if (get().activeDocId === doc.docId) get().setView('edit')
          }
        })
      },
      async rename(target, name) {
        if (target.root) return get().updateRoot({ rootId: target.rootId, name })
        writable(target.rootId)
        await changeTree(async () => {
          const prefix = `${target.rootId}:`
          if (target.docId) {
            const normalized = name.includes('.') ? name : name + '.md'
            confirmDestination(target.docId, prefix + joinPath(parentPath(idPath(target.docId)), normalized), false)
            const { tree, doc, oldDocId, moved } = await api.post('doc/rename', { docId: target.docId, newName: name })
            set({ tree })
            if (moved) changePaths(oldDocId, doc.docId, false, doc)
          } else {
            const from = prefix + target.folderPath + '/'
            confirmDestination(from, prefix + joinPath(parentPath(target.folderPath), name) + '/', true)
            const { tree, folderPath, moved } = await api.post('folder/rename', {
              rootId: target.rootId, folderPath: target.folderPath, newName: name,
            })
            set({ tree })
            if (moved) changePaths(from, prefix + folderPath + '/', true)
          }
        })
      },
      async move(target, destination) {
        writable(target.rootId)
        if (target.rootId !== destination.rootId) throw new Error('只能在同一挂载目录内移动')
        if (!target.docId && (destination.folderPath === target.folderPath ||
          destination.folderPath.startsWith(target.folderPath + '/'))) throw new Error('不能移动到自身或子目录')
        await changeTree(async () => {
          const prefix = `${target.rootId}:`
          const next = prefix + joinPath(destination.folderPath, target.name)
          if (target.docId) {
            confirmDestination(target.docId, next, false)
            const { tree, doc, oldDocId, moved } = await api.post('doc/move', { docId: target.docId, targetFolder: destination.folderPath })
            set({ tree })
            if (moved) changePaths(oldDocId, doc.docId, false, doc)
          } else {
            const from = prefix + target.folderPath + '/'
            confirmDestination(from, next + '/', true)
            const { tree, folderPath, moved } = await api.post('folder/move', {
              rootId: target.rootId, folderPath: target.folderPath, targetFolder: destination.folderPath,
            })
            set({ tree })
            if (moved) changePaths(from, prefix + folderPath + '/', true)
          }
        })
      },
      async remove(target) {
        writable(target.rootId)
        await changeTree(async () => {
          if (target.docId) {
            const version = find(target.docId)?.document?.doc.version ?? (await api.read(target.docId)).doc.version
            const { tree, deletedDocId, trashItem } = await api.post('doc/delete', { docId: target.docId, version })
            set(state => ({ tree, trash: [trashItem, ...state.trash], trashCount: state.trashCount + 1 }))
            changePaths(deletedDocId, null, false)
          } else {
            const { tree, deletedFolderPath, trashItem } = await api.post('folder/delete', { rootId: target.rootId, folderPath: target.folderPath })
            set(state => ({ tree, trash: [trashItem, ...state.trash], trashCount: state.trashCount + 1 }))
            changePaths(`${target.rootId}:${deletedFolderPath}/`, null, true)
          }
        })
      },
      async restoreTrash(request) {
        await changeTree(async () => {
          const { tree, trashCount } = await api.post('trash/restore', request)
          set(state => ({ tree, trashCount, trash: state.trash.filter(item => item.id !== request.id) }))
        })
        get().notify('已恢复')
      },
      async purgeTrash(id) {
        let recycled = 0
        await changeTree(async () => {
          const result = id ? await api.post('trash/delete', { id }) : await api.post('trash/empty', {})
          recycled = result.recycledAssets ?? 0
          set(state => ({ trashCount: result.trashCount, trash: id ? state.trash.filter(item => item.id !== id) : [] }))
        })
        if (recycled > 0) {
          get().notify(`已彻底删除，并自动将 ${recycled} 张无引用图片移入图片回收站`)
          void get().refreshAssets().catch(() => {})
        }
      },
    }
  })
  const unwatch = drafts.watch((id, draft) => {
    const state = store.getState()
    const tab = state.tabs.find(t => t.id === id)
    if (tab && draft?.text !== tab.text) {
      state.notify(draft ? '另一窗口已更新此文档的草稿，当前内容保持不变。' : '另一窗口已清除此文档的草稿。')
    }
  })
  return Object.assign(store, { dispose: unwatch })
}

export type WorkbenchStore = ReturnType<typeof createWorkbenchStore>
export const WorkbenchContext = createContext<WorkbenchStore | null>(null)
export function useWorkbench<T>(selector: (state: Workbench) => T): T {
  const store = useContext(WorkbenchContext)
  if (!store) throw new Error('Workbench provider is missing')
  return useStore(store, selector)
}
export function useWorkbenchStore() {
  const store = useContext(WorkbenchContext)
  if (!store) throw new Error('Workbench provider is missing')
  return store
}
