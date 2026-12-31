import { createContext, useContext } from 'react'
import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import { parseOutline } from '../features/outline/outlineParser'
import { toggleTask } from '../features/reader/markdownPipeline'
import { extractAssetIds, formatBytes } from '../features/editor/imageUpload'
import { ApiError } from '../api/client'
import type { ApiClient } from '../api/client'
import type { Connection } from '../api/events'
import { isExternalDocId } from '../types/api'
import type {
  AssetItem, AssetSummary, Capabilities, DocType, DocumentDto, DocumentResult, ExternalOpenPayload, Fields, FolderLocation, IndexedRoot, PrefsPatch,
  IndexedTask, PostRoutes, RootNode, SearchQuery, SearchResult, Tag, TaskQuery, TaskResult, TrashItem, TrashRestore, WorkspaceEvent,
} from '../types/api'
import type {
  ContentTarget, Cursor, InlineEdit, ModalState, Preferences, RailView, Tab, TreeTarget, ViewMode,
} from '../types/ui'
import { createDraftStore, sameDraft } from './drafts'
import type { Draft, DraftResult, DraftStore } from './drafts'
import { loadUiPreferences, saveUiPreferences, type UiPreferences } from './uiPreferences'
import { installAutoSave } from './autoSave'
import { createDocumentMemory } from './documentMemory'
import { dailyNote } from '../utils/dailyNote'
import { normalizeTheme } from '../theme/catalog'
import { clampWidth, isCompactWorkspace } from '../utils/panelLayout'

const defaults: Preferences = {
  theme: 'native', fontSize: 'md', contentWidth: 'comfortable',
  sidebarWidth: 240, inspectorWidth: 240, sidebarClosed: false, outlineOpen: false, inspectorTab: 'outline',
}
const initialCursor = { line: 1, column: 1 }

function oneOf<T extends string>(value: unknown, options: T[], fallback: T): T {
  return options.find(option => option === value) ?? fallback
}
function preferenceValues(fields: Fields): Preferences {
  return {
    theme: normalizeTheme(fields.theme),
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
export const displayExternalPath = (path: string) => path.replace(/^\/Users\/[^/]+(?=\/|$)/, '~')
export const documentName = (tab: Pick<Tab, 'id' | 'document' | 'externalFile'>) =>
  tab.document?.doc.name ?? tab.externalFile?.name ?? baseName(tab.externalFile?.path ?? idPath(tab.id))
export const isUnsavedExternal = (tab: Tab) => isExternalDocId(tab.id) && (tab.dirty || tab.saving || !!tab.inline)
export const hasUnsavedExternal = (state: Pick<Workbench, 'tabs'>) => state.tabs.some(isUnsavedExternal)

export function tabAssetIds(tabs: Tab[]) {
  const ids = new Set<string>()
  for (const tab of tabs) {
    if (isExternalDocId(tab.id)) continue
    if (tab.dirty) for (const id of extractAssetIds(tab.text)) ids.add(id)
    if (tab.inline) {
      for (const id of extractAssetIds(tab.inline.title)) ids.add(id)
      for (const id of extractAssetIds(tab.inline.value)) ids.add(id)
    }
  }
  return ids
}

export function treeDocIds(tree: RootNode[]) {
  const ids = new Set<string>()
  const visit = (node: RootNode | RootNode['children'][number]) => {
    if (node.type === 'file') ids.add(node.docId)
    else node.children.forEach(visit)
  }
  tree.forEach(visit)
  return ids
}

const emptyAssetSummary: AssetSummary = {
  totalCount: 0, totalBytes: 0, savedBytes: 0, referencedCount: 0,
  unreferencedCount: 0, unreferencedBytes: 0, trashedCount: 0, trashedBytes: 0, offlineRoots: false,
}
export interface RestoreTarget {
  readonly tab: Readonly<Tab>
  readonly snapshotId: string
  readonly drafts: readonly Draft[]
}

export interface Workbench {
  api: ApiClient
  visibleLine: number
  setVisibleLine(line: number): void
  setDocPrefs(id: string, patch: Fields): void
  captureRestore(tab: Tab, snapshotId: string): RestoreTarget
  checkRestore(id: string, snapshotId: string, expected: RestoreTarget): void
  restoreSnapshot(id: string, snapshotId: string, version: string, confirmEmpty: boolean, expected?: RestoreTarget): Promise<void>
  bootstrapEpoch: number
  ready: boolean
  startupError: string | null
  tauri: boolean
  roots: IndexedRoot[]
  tree: RootNode[]
  docTypes: DocType[]
  capabilities: Capabilities
  tags: Tag[]
  taskFilters: TaskQuery
  tasks: TaskResult | null
  tasksLoading: boolean
  tasksError: string | null
  trash: TrashItem[]
  trashCount: number
  trashStatus: 'idle' | 'loading' | 'ready' | 'error'
  trashError: string | null
  assets: AssetItem[]
  assetSummary: AssetSummary
  assetsLoading: boolean
  stars: string[]
  recent: string[]
  tabs: Tab[]
  cursorByDocId: Record<string, Cursor>
  draftWarning: string | null
  draftConflicts: string[]
  draftRevision: number
  keepDraft(id: string): void
  retryDrafts(): void
  dispose(): void
  activeDocId: string | null
  history: string[]
  historyIndex: number
  rail: RailView
  view: ViewMode
  modeById: Partial<Record<string, ViewMode>>
  prefs: Preferences
  uiPrefs: UiPreferences
  modal: ModalState | null
  toast: { id: number; message: string } | null
  connection: Connection
  changingTree: boolean
  jump: ContentTarget | null
  treeFocus: (FolderLocation & { docId?: string }) | null
  compactPanel: 'sidebar' | 'inspector' | null
  closeCompactPanel(): void
  zenMode: boolean
  setZenMode(next: boolean): void
  toggleZenMode(): void
  bootstrap(): Promise<void>
  openDoc(id: string, line?: number): Promise<void>
  openExternalFiles(files: ExternalOpenPayload[], isActive?: () => boolean): Promise<void>
  checkExternalFiles(): Promise<void>
  saveUnsavedExternalFiles(): Promise<boolean>
  releaseExternalFiles(): Promise<void>
  openDailyNote(): Promise<void>
  setTaskFilters(patch: TaskQuery): void
  toggleTaskItem(item: IndexedTask): Promise<void>
  retryDoc(id: string): Promise<void>
  closeTab(id: string): void
  requestCloseTab(id: string): void
  togglePin(id: string): void
  closeTabs(id: string, scope: 'others' | 'right' | 'saved'): void
  navigate(step: -1 | 1): void
  edit(id: string, text: string): void
  setCursor(id: string, cursor: Cursor): void
  jumpTo(id: string, line: number): void
  save(id: string, confirmEmpty?: boolean, comparedVersion?: string): Promise<boolean>
  setInline(id: string, inline?: InlineEdit): void
  commitText(id: string, source: string, next: string, message: string,
    options?: { inline?: InlineEdit; order?: Fields; confirmEmpty?: boolean }): Promise<boolean>
  reload(id: string, keepDraft?: boolean, expected?: Tab): Promise<void>
  onEvent(event: WorkspaceEvent): Promise<void>
  setConnection(connection: Connection): void
  setRail(rail: RailView): void
  focusFolder(folder: FolderLocation & { docId?: string }): void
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
  setUiPrefs(patch: Partial<UiPreferences>): void
  listDrafts(): Draft[]
  listLegacyDrafts(): Draft[]
  claimLegacyDraft(draft: Draft): void
  discardOrphan(id: string, expected?: Tab): void
  openDraft(draft: Draft): Promise<void>
  discardDraft(draft: Draft): Promise<void>
  toggleStar(id: string): void
  search(query: SearchQuery, signal?: AbortSignal): Promise<SearchResult>
  refreshWorkspace(): Promise<void>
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
  create(target: FolderLocation, name: string, folder: boolean, content?: string, saveAs?: Tab): Promise<void>
  rename(target: TreeTarget, name: string): Promise<void>
  move(target: TreeTarget, folder: FolderLocation): Promise<void>
  remove(target: TreeTarget): Promise<void>
  restoreTrash(request: TrashRestore): Promise<void>
  purgeTrash(id?: string): Promise<void>
}

function checkDiscardTarget(tab: Tab, expected: Tab) {
  if (tab.id !== expected.id || tab.dirty !== expected.dirty || tab.text !== expected.text || tab.baseVersion !== expected.baseVersion ||
    tab.editorRevision !== expected.editorRevision || tab.orphanedDraftRev !== expected.orphanedDraftRev ||
    tab.orphaned !== expected.orphaned || tab.inline !== expected.inline ||
    (expected.restoredFrom ? !sameDraft(tab.restoredFrom ?? null, expected.restoredFrom) : !!tab.restoredFrom)) {
    throw new Error('草稿已变化，请重新确认。')
  }
}

export function createWorkbenchStore(api: ApiClient, drafts: DraftStore = createDraftStore(), tauri = false) {
  const documentMemory = createDocumentMemory()
  let disposed = false
  let disconnect: () => void
  let unwatch: () => void
  const store = createStore<Workbench>((set, get) => {
    let bootstrapEpoch = 0
    const stale = (epoch: number) => disposed || epoch !== bootstrapEpoch
    // Editors may still hold an upload callback while preparing image bytes.
    function workspaceApi(epoch: number): ApiClient {
      function requireReady() {
        if (!get().ready || stale(epoch)) throw new Error('工作区尚未就绪或已切换。')
      }
      return {
        ...api,
        async post(route, body, signal) { requireReady(); return api.post(route, body, signal) },
        async downloadBundle(payload) { requireReady(); return api.downloadBundle(payload) },
        async uploadBundle(file) { requireReady(); return api.uploadBundle(file) },
        async uploadAsset(...args) { requireReady(); return api.uploadAsset(...args) },
        async previewSnapshot(...args) { requireReady(); return api.previewSnapshot(...args) },
        async updateRoot(body) { requireReady(); return api.updateRoot(body) },
      }
    }
    const reportError = (epoch: number) => (error: unknown) => {
      if (!stale(epoch)) get().notify(errorMessage(error))
    }
    let refreshTimer: ReturnType<typeof setTimeout> | undefined
    let tasksRequest: AbortController | undefined
    let dailyRequest: Promise<void> | undefined
    const taskWrites = new Set<string>()
    let workspaceRevision = 0
    let trashRequest = 0
    let trashRevision = 0
    let sequence = 0
    const acknowledged = new Set<string>()
    let prefsTimer: ReturnType<typeof setTimeout> | undefined
    let pendingPrefs: PrefsPatch = {}
    let prefsQueue = Promise.resolve()
    let hadPins = false
    let lastWorkspaceDocId: string | null = null
    let lastNavigation = ''
    const requests = new Map<string, Promise<'missing' | void>>()
    const reloadRequests = new Map<string, symbol>()
    const backlinksRequests = new Map<string, symbol>()
    const pendingEvents = new Map<string, WorkspaceEvent>()
    const deferredEvents: WorkspaceEvent[] = []
    const pendingChecks = new Set<string>()
    const checks = new Map<string, symbol>()
    let suppressLegacyTreeUntil = 0
    let initialResync: Extract<WorkspaceEvent, { type: 'resync' }> | undefined

    function clearDocRequests(id: string) {
      requests.delete(id)
      reloadRequests.delete(id)
      backlinksRequests.delete(id)
      pendingEvents.delete(id)
      queuedSaves.delete(id)
      pendingChecks.delete(id)
      checks.delete(id)
      documentMemory.close(id)
    }

    const activeDraftAssetIds = () => {
      const ids = tabAssetIds(get().tabs)
      for (const draft of [...drafts.list(), ...drafts.legacyRecords()]) {
        for (const id of extractAssetIds(draft.text)) ids.add(id)
      }
      return [...ids]
    }
    const find = (id: string) => get().tabs.find(tab => tab.id === id)
    // Object spread snapshots getters. Reattach the live compatibility accessor on tab creation/patch.
    function liveTab(tab: Omit<Tab, 'cursor'>): Tab {
      return { ...tab, get cursor() { return get().cursorByDocId[this.id] ?? initialCursor } }
    }
    const loadingTab = (id: string, pinned = false) => liveTab({
      id, document: null, text: '', baseVersion: '', dirty: false, localEdited: false, saving: false, externalChanged: false,
      ...(pinned ? { pinned } : {}),
    })
    const updateTab = (id: string, patch: Partial<Tab>) =>
      set(state => ({ tabs: state.tabs.map(tab => {
        if (tab.id !== id) return tab
        if ((patch.text !== undefined && patch.text !== tab.text) ||
            (patch.editorRevision !== undefined && patch.editorRevision !== tab.editorRevision)) documentMemory.clearEditor(id)
        const next = { ...tab, ...patch }
        if (isExternalDocId(id)) {
          // A pending read/save or a replayed delivery may still carry an older grant.
          let generation = tab.externalGeneration
          for (const candidate of [next.externalGeneration, next.document?.doc.externalGeneration]) {
            if (candidate !== undefined && (generation === undefined || candidate > generation)) generation = candidate
          }
          next.externalGeneration = generation
          if (next.document && generation !== next.document.doc.externalGeneration) {
            next.document = { ...next.document, doc: { ...next.document.doc, externalGeneration: generation } }
          }
        }
        return liveTab(next)
      }) }))

    function warnDraft(result: DraftResult) {
      if (result === 'stored') {
        if (get().draftWarning && !drafts.hasPending()) set({ draftWarning: null })
        return
      }
      const draftWarning = result === 'quota' ? '浏览器草稿空间已满。草稿保留在当前页面，请及时保存。' :
        '浏览器草稿存储不可用。草稿保留在当前页面，请及时保存。'
      if (get().draftWarning !== draftWarning) {
        set({ draftWarning })
        get().notify(draftWarning)
      }
    }
    // If the server moved a file but a concurrent draft occupies its new
    // key, keep edits under the old key until this tab is saved or discarded.
    const retainedKeys = new Map<string, string>()
    const draftKey = (id: string) => retainedKeys.get(id) ?? id
    function setConflict(id: string, conflict: boolean) {
      const ids = get().draftConflicts
      if (ids.includes(id) !== conflict) set({ draftConflicts: conflict ? [...ids, id] : ids.filter(item => item !== id) })
    }
    function checkDraft(id: string, recover = false, afterWrite = false) {
      if (isExternalDocId(id)) return
      const tab = find(id)
      if (!tab?.document) return
      const { conflict, draft, single } = drafts.recovery(draftKey(id), tab.document.doc.text, tab.text)
      // Another session can advance its draft during a save. Keep that
      // conflict visible even after our own text has become the disk version.
      const competing = !tab.dirty && !!draft && (afterWrite || get().draftConflicts.includes(id))
      setConflict(id, (conflict || competing) && !acknowledged.has(id))
      // A legacy record may have been readable but too large to migrate.
      if (recover && !tab.dirty && drafts.hasPending(draftKey(id))) flushDrafts()
      if (recover && draft && !competing && !tab.orphaned && !acknowledged.has(id) && !tab.dirty && !tab.inline && !tab.saving) {
        const restoredFrom = single && draft.ownerId !== drafts.owner(draft.docId) ? draft : undefined
        updateTab(id, { ...fromDocument(tab.document, tab, draft), restoredFrom })
        get().notify('已恢复本地草稿，可在偏好设置中查看。')
      }
    }
    function takeOver(tab: Tab) {
      if (!tab.restoredFrom) return
      warnDraft(drafts.removeIfSame(tab.restoredFrom))
      updateTab(tab.id, { restoredFrom: undefined })
    }
    function afterFlush(result: DraftResult, keys: string[]) {
      warnDraft(result)
      for (const tab of get().tabs) {
        const key = draftKey(tab.id)
        if (!keys.includes(key)) continue
        if (tab.localEdited && !drafts.hasPending(key)) takeOver(tab)
        if (!acknowledged.has(tab.id)) checkDraft(tab.id)
      }
    }
    function flushDrafts() { warnDraft(drafts.flush()) }
    function submittedDraft(tab: Tab) {
      const draft = drafts.get(draftKey(tab.id))
      return draft?.text === tab.text ? draft : null
    }
    function orphanSource(tab: Tab) {
      const key = draftKey(tab.id)
      const owner = drafts.owner(key)
      const mine = sourceDraft(key, owner)
      if (mine?.text === tab.text && mine.baseVersion === tab.baseVersion) return mine
      if (tab.restoredFrom?.text === tab.text) return tab.restoredFrom
      // A remote rename can move this exact revision before Save As.
      if (tab.orphanedDraftRev !== undefined) {
        return drafts.list().find(item => item.ownerId === owner && item.movedFromDocId &&
          item.rev === tab.orphanedDraftRev && item.text === tab.text && item.baseVersion === tab.baseVersion)
      }
    }
    function persistDraft(tab: Tab, previous?: Draft | null, afterWrite = false) {
      if (isExternalDocId(tab.id)) return
      const key = draftKey(tab.id)
      if (afterWrite) takeOver(tab)
      if (!tab.dirty) {
        warnDraft(drafts.clearSaved(key, tab.text, previous))
        retainedKeys.delete(tab.id)
        checkDraft(tab.id, false, afterWrite)
        return
      }
      const content = { baseVersion: tab.baseVersion, text: tab.text, label: documentName(tab) }
      if (afterWrite || disposed) {
        warnDraft(drafts.set(key, content))
        checkDraft(tab.id)
      } else {
        warnDraft(drafts.scheduleWrite(key, content, afterFlush))
      }
    }
    function fromDocument(result: DocumentResult, tab: Tab, draft: Draft | null = null): Tab {
      const dirty = draft !== null && draft.text !== result.doc.text
      return {
        ...tab, editorRevision: ++sequence, pendingOrder: undefined, document: result, text: dirty ? draft.text : result.doc.text,
        baseVersion: dirty ? draft.baseVersion : result.doc.version,
        dirty, localEdited: false, restoredFrom: undefined, orphaned: false, orphanedDraftRev: undefined,
        externalChanged: dirty && draft.baseVersion !== result.doc.version, error: undefined,
      }
    }

    function flushPrefs() {
      clearTimeout(prefsTimer)
      const patch = pendingPrefs
      pendingPrefs = {}
      if (Object.keys(patch).length) {
        const epoch = bootstrapEpoch
        prefsQueue = prefsQueue.then(async () => {
          if (stale(epoch)) return
          try { await api.post('prefs/update', patch) }
          catch (error) { reportError(epoch)(error) }
        })
      }
      return prefsQueue
    }
    function queuePrefs(patch: PrefsPatch) {
      if (!get().ready) return
      pendingPrefs = { ...pendingPrefs, ...patch, preferences: { ...pendingPrefs.preferences, ...patch.preferences } }
      if (disposed) return
      clearTimeout(prefsTimer)
      prefsTimer = setTimeout(() => { if (!get().changingTree) void flushPrefs() }, 120)
    }
    function navigationSnapshot(tabs: Tab[], recent: string[]) {
      return { openTabs: tabs.map(tab => tab.id), pinnedTabs: tabs.filter(tab => tab.pinned).map(tab => tab.id),
        lastDocId: lastWorkspaceDocId, recentDocs: recent.filter(id => !isExternalDocId(id)) }
    }
    function navigationPrefs(onlyChanges = false) {
      const state = get()
      const tabs = state.tabs.filter(tab => !isExternalDocId(tab.id))
      if (!isExternalDocId(state.activeDocId)) lastWorkspaceDocId = state.activeDocId
      else if (!tabs.some(tab => tab.id === lastWorkspaceDocId)) lastWorkspaceDocId = tabs[0]?.id ?? null
      const snapshot = navigationSnapshot(tabs, state.recent)
      const signature = JSON.stringify(snapshot)
      if (onlyChanges && signature === lastNavigation) return
      lastNavigation = signature
      const { pinnedTabs, openTabs, lastDocId, recentDocs } = snapshot
      const pins: Fields = hadPins || pinnedTabs.length ? { pinnedTabs } : {}
      hadPins = pinnedTabs.length > 0
      queuePrefs({ preferences: { openTabs, lastDocId, ...pins }, recentDocs })
    }

    const releaseExternal = (tab: Tab) => api.closeExternalDoc(tab.id, tab.externalGeneration)

    function removeTabs(ids: Set<string>) {
      if (!ids.size) return
      flushDrafts()
      const cursorByDocId = { ...get().cursorByDocId }
      for (const id of ids) {
        acknowledged.delete(id)
        delete cursorByDocId[id]
      }
      set({ cursorByDocId, draftConflicts: get().draftConflicts.filter(id => !ids.has(id)) })
      const { tabs, activeDocId } = get()
      const externalOnly = [...ids].every(isExternalDocId)
      for (const id of ids) {
        clearDocRequests(id)
        const tab = tabs.find(item => item.id === id)
        if (tab && isExternalDocId(id)) void releaseExternal(tab).catch(reportError(bootstrapEpoch))
      }
      const { history, historyIndex, modeById } = get()
      const released = (id: string) => isExternalDocId(id) && ids.has(id)
      if ([...ids].some(isExternalDocId)) {
        const modes = { ...modeById }
        for (const id of ids) if (released(id)) delete modes[id]
        set({ modeById: modes, history: history.filter(id => !released(id)),
          historyIndex: history.slice(0, historyIndex + 1).filter(id => !released(id)).length - 1 })
      }
      const remaining = tabs.filter(tab => !ids.has(tab.id))
      if (activeDocId && ids.has(activeDocId)) {
        const position = tabs.findIndex(tab => tab.id === activeDocId)
        const adjacent = tabs.slice(position + 1).find(tab => !ids.has(tab.id)) ??
          tabs.slice(0, position).reverse().find(tab => !ids.has(tab.id))
        if (adjacent) {
          const target = externalOnly && !isExternalDocId(adjacent.id)
            ? remaining.find(tab => tab.id === lastWorkspaceDocId) ?? adjacent : adjacent
          set({ tabs: remaining })
          void openDocument(target.id, undefined, !externalOnly)
          if (isExternalDocId(target.id)) navigationPrefs(externalOnly)
          return
        }
        set({ tabs: remaining, activeDocId: null, view: 'read', jump: null, treeFocus: null })
      } else set({ tabs: remaining })
      navigationPrefs(externalOnly)
    }

    function load(id: string) {
      if (!get().ready) return
      const epoch = bootstrapEpoch
      const pending = requests.get(id)
      if (pending) return pending
      const roots = get().roots
      const request: Promise<'missing' | void> = api.read(id).then(result => {
        if (stale(epoch)) return
        const tab = find(id)
        if (requests.get(id) !== request || !tab || tab.document) return
        if (roots !== get().roots) {
          const root = get().roots.find(item => item.id === result.doc.rootId)
          if (root) result.doc = { ...result.doc, rootName: root.name, readOnly: root.readOnly }
        }
        if (result.doc.docId !== id) throw new Error('读取结果与请求的文档不一致。')
        if (!isExternalDocId(id)) drafts.matchLegacy(id, result.doc.version)
        updateTab(id, fromDocument(result, tab))
        checkDraft(id, true)
      }).catch(error => {
        if (!stale(epoch) && requests.get(id) === request && find(id)) {
          updateTab(id, { error: errorMessage(error) })
          if (error instanceof ApiError && error.status === 404) return 'missing' as const
        }
      }).finally(() => {
        if (!stale(epoch) && requests.get(id) === request) {
          requests.delete(id)
          const event = pendingEvents.get(id)
          pendingEvents.delete(id)
          if (event) void get().onEvent(event)
          if (pendingChecks.has(id)) void reconcileDisk(id)
        }
      })
      requests.set(id, request)
      return request
    }
    async function openDocument(id: string, line?: number, recordRecent = true) {
      if (!get().ready || (isExternalDocId(id) && !find(id))) return
      flushDrafts()
      if (!find(id)) set(state => ({ tabs: [...state.tabs, loadingTab(id)] }))
      visit(id, recordRecent)
      if (!get().zenMode && get().compactPanel === 'sidebar') get().closeCompactPanel()
      if (line) get().jumpTo(id, line)
      if (!isExternalDocId(id)) navigationPrefs(!recordRecent)
      if (!find(id)?.document) return load(id)
      if (isExternalDocId(id)) return reconcileDisk(id)
      checkDraft(id, true)
      void get().refreshBacklinks(id)
    }
    function visit(id: string, recordRecent = true) {
      const { history, historyIndex, recent, modeById } = get()
      const next = history[historyIndex] === id ? history : [...history.slice(0, historyIndex + 1), id]
      set({
        activeDocId: id, jump: get().activeDocId === id ? get().jump : null, treeFocus: null, history: next, historyIndex: next === history ? historyIndex : next.length - 1,
        recent: !recordRecent || isExternalDocId(id) ? recent : [id, ...recent.filter(docId => docId !== id)].slice(0, 40),
        view: modeById[id] ?? 'read',
      })
    }

    function remap(translateWorkspaceId: (id: string) => string | null, preserveDrafts = false, movedDoc?: DocumentDto) {
      const translate = (id: string) => isExternalDocId(id) ? id : translateWorkspaceId(id)
      flushDrafts()
      const state = get()
      const { tabs, activeDocId, history, historyIndex, modeById, recent, stars, jump } = state
      const moved = new Set<string>()
      const draftList = drafts.list()
      for (const draft of draftList) {
        const nextId = translate(draft.docId)
        if (nextId === draft.docId) continue
        if (nextId) {
          if (moved.has(draft.docId)) continue
          moved.add(draft.docId)
          const result = drafts.move(draft.docId, nextId)
          if (typeof result === 'object') {
            if (find(draft.docId)?.dirty) retainedKeys.set(nextId, draft.docId)
            get().notify('文件已移动，目标已有草稿。两份草稿均已保留，当前编辑仍在原路径下。')
          } else warnDraft(result)
        } else if (!preserveDrafts && draft.ownerId === drafts.owner(draft.docId)) {
          warnDraft(drafts.clearSaved(draft.docId, draft.text, draft))
        }
      }
      const updated: Tab[] = []
      const cursorByDocId: Record<string, Cursor> = {}
      const ids = new Set<string>()
      for (const tab of tabs) {
        const id = translate(tab.id)
        if (id !== tab.id) clearDocRequests(tab.id)
        if (!id || ids.has(id)) continue
        ids.add(id)
        if (state.cursorByDocId[tab.id]) cursorByDocId[id] = tab.cursor
        if (id === tab.id) {
          updated.push(tab)
          continue
        }
        const relPath = idPath(id)
        const document = tab.document && {
          ...tab.document,
          doc: movedDoc?.docId === id ? movedDoc : { ...tab.document.doc, docId: id, relPath, name: baseName(relPath) },
        }
        const movedSource = tab.restoredFrom && { ...tab.restoredFrom, docId: draftKey(id), rev: tab.restoredFrom.rev ?? 0 }
        const restoredFrom = movedSource && drafts.list(movedSource.docId).find(item => sameDraft(item, movedSource))
        const updatedTab = liveTab({ ...tab, id, document, restoredFrom, error: undefined })
        if (document && movedDoc?.docId === id && tab.dirty) {
          updated.push(liveTab({ ...updatedTab, externalChanged: tab.baseVersion !== document.doc.version }))
        } else updated.push(document && movedDoc?.docId === id ? liveTab(fromDocument(document, updatedTab)) : updatedTab)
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
        cursorByDocId,
        draftConflicts: remapList(get().draftConflicts),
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
        return liveTab({ ...tab, document: { ...document, doc: { ...doc, rootName: root.name, readOnly: root.readOnly } } })
      }) }))
    }
    async function changeTree(action: (epoch: number) => Promise<void>) {
      if (!get().ready) return
      const epoch = bootstrapEpoch
      if (get().changingTree || get().tabs.some(tab => tab.saving)) throw new Error('请等待当前文件操作完成')
      flushDrafts()
      set({ changingTree: true })
      trashRevision++
      if (get().trashStatus === 'loading') set({ trashStatus: 'idle' })
      workspaceRevision++
      try {
        await flushPrefs()
        if (!stale(epoch)) await action(epoch)
      } finally {
        if (!stale(epoch)) {
          workspaceRevision++
          set({ changingTree: false })
          void flushPrefs()
          for (const event of deferredEvents.splice(0)) void get().onEvent(event)
          for (const id of pendingChecks) void reconcileDisk(id)
          scheduleRefresh()
        }
      }
    }
    function scheduleRefresh() {
      if (disposed) return
      clearTimeout(refreshTimer)
      refreshTimer = setTimeout(() => { void refreshWorkspace() }, 110)
    }
    async function refreshWorkspace() {
      if (disposed || !get().ready || get().changingTree) return
      const revision = ++workspaceRevision
      try {
        const [result, tags] = await Promise.all([
          api.post('tree', {}), api.post('tags', {}), readTrash(false),
        ])
        if (revision !== workspaceRevision) return
        syncRoots(result.roots, result.tree)
        set({ tags: tags.tags })
        void refreshTasks()
        const active = get().activeDocId
        if (active && find(active)?.document) await get().refreshBacklinks(active)
        if (revision === workspaceRevision && get().rail === 'assets') await get().refreshAssets()
      } catch (error) {
        if (revision === workspaceRevision && get().connection === 'online') get().notify(errorMessage(error))
      }
    }

    async function readTrash(interactive: boolean) {
      if (disposed || !get().ready || get().changingTree) return
      if (!interactive && get().trashStatus === 'loading') return
      const request = ++trashRequest
      const revision = trashRevision
      const epoch = bootstrapEpoch
      if (interactive) set({ trashStatus: 'loading', trashError: null })
      const current = () => request === trashRequest && revision === trashRevision && !stale(epoch)
      try {
        const { items } = await api.post('trash/list', {})
        if (current()) {
          set({ trash: items, trashCount: items.length, trashStatus: 'ready', trashError: null })
        }
      } catch (error) {
        if (current()) {
          set({ trashStatus: 'error', trashError: errorMessage(error) })
        }
      }
    }

    async function refreshTasks() {
      if (disposed || !get().ready || get().rail !== 'tasks') return
      tasksRequest?.abort()
      const request = new AbortController()
      tasksRequest = request
      const { taskFilters, roots } = get()
      if (taskFilters.rootId && !roots.some(root => root.id === taskFilters.rootId)) {
        set({ taskFilters: { ...taskFilters, rootId: undefined }, tasks: null })
      }
      set({ tasksLoading: true, tasksError: null })
      try {
        const tasks = await api.post('tasks', get().taskFilters, request.signal)
        if (!request.signal.aborted) set({ tasks, tasksLoading: false })
      } catch (error) {
        if (!request.signal.aborted) set({ tasksError: errorMessage(error), tasksLoading: false })
      }
    }

    function draftsChanged() { set(state => ({ draftRevision: state.draftRevision + 1 })) }
    const sourceDraft = (key: string, ownerId?: string) => drafts.list(key).find(item => item.ownerId === ownerId)
    function reconcilePassive(tab: Tab, source: Draft | undefined) {
      if (!tab.document || !tab.restoredFrom || tab.localEdited || tab.inline || tab.saving || tab.orphaned) return
      if (!source || tab.externalChanged || source.baseVersion !== tab.document.doc.version) {
        // A save can withdraw the source before or after its doc_changed event.
        void get().reload(tab.id)
      } else if (!sameDraft(source, tab.restoredFrom)) {
        updateTab(tab.id, { ...fromDocument(tab.document, tab, source), restoredFrom: source })
      }
    }
    unwatch = drafts.watch((key, _eventDraft, ownerId) => {
      if (!get().ready) return
      draftsChanged()
      const tab = get().tabs.find(item => draftKey(item.id) === key)
      if (!tab) return
      acknowledged.delete(tab.id)
      // Removing the previous revision after publication is not a withdrawal.
      const draft = sourceDraft(key, ownerId)
      if (tab.restoredFrom?.ownerId === ownerId) reconcilePassive(tab, draft)
      if (draft?.text !== tab.text) {
        get().notify(draft ? '另一窗口已更新此文档的草稿。' : '另一窗口已清除此文档的草稿。')
      }
      checkDraft(tab.id, !!draft)
    })
    const queuedSaves = new Set<string>()
    async function finishWrite(id: string) {
      const event = pendingEvents.get(id)
      pendingEvents.delete(id)
      if (event) void get().onEvent(event)
      const tab = find(id)
      if (tab?.restoredFrom) reconcilePassive(tab, sourceDraft(draftKey(id), tab.restoredFrom.ownerId))
      if (pendingChecks.has(id)) {
        if (checks.has(id)) return
        await reconcileDisk(id)
      }
      resumeSave(id)
    }

    function resumeSave(id: string) {
      const tab = find(id)
      if (disposed || !tab || tab.saving || tab.inline || pendingChecks.has(id)) return
      if (queuedSaves.delete(id) && !tab.externalChanged) void get().save(id)
    }

    async function reconcileDisk(id: string) {
      const tab = find(id)
      if (!tab) return
      const external = isExternalDocId(id)
      if (tab.saving || (tab.inline && !external) || requests.has(id) || checks.has(id) || get().changingTree) {
        pendingChecks.add(id)
        return
      }
      pendingChecks.delete(id)
      const epoch = bootstrapEpoch
      const request = Symbol()
      checks.set(id, request)
      try {
        const result = await api.post('doc/check', { docId: id })
        const current = find(id)
        if (stale(epoch) || checks.get(id) !== request || !current) return
        if (current.saving || get().changingTree ||
            current.document?.doc.version !== tab.document?.doc.version) {
          pendingChecks.add(id)
          return
        }
        // A newer notification arrived during this read. Check again before applying it.
        if (pendingChecks.has(id)) return
        // Permission changes can update an inline editor without replacing its source text.
        if (current.inline && (!external || !result.exists || result.version !== current.document?.doc.version)) {
          pendingChecks.add(id)
          return
        }
        if (external) {
          if (!result.exists) {
            updateTab(id, { orphaned: true })
            return
          }
          const document = current.document
          if (document && result.readOnly !== undefined && result.readOnly !== document.doc.readOnly) {
            updateTab(id, { document: { ...document, doc: { ...document.doc, readOnly: result.readOnly } }, orphaned: false })
          } else if (current.orphaned) updateTab(id, { orphaned: false })
        } else if (current.orphaned) return
        if (current.inline) return
        const rootId = current.document?.doc.rootId ?? id.split(':')[0]
        if (!result.exists) {
          await applyDocEvent({ type: 'doc_deleted', docId: id, rootId })
        } else if (!current.document) {
          await load(id)
        } else if (current.dirty && result.version === current.baseVersion && result.version !== current.document.doc.version) {
          await get().reload(id)
        } else if (result.version !== current.document.doc.version) {
          await applyDocEvent({ type: 'doc_changed', docId: id, rootId, version: result.version, mtimeMs: result.mtimeMs })
        } else if (current.externalChanged && result.version === current.baseVersion) {
          updateTab(id, { externalChanged: false })
        }
      } catch (error) {
        if (checks.get(id) === request) reportError(epoch)(error)
      } finally {
        if (!stale(epoch) && checks.get(id) === request) {
          checks.delete(id)
          const current = find(id)
          if (pendingChecks.has(id) && current && !current.saving && !current.inline && !get().changingTree)
            await reconcileDisk(id)
          resumeSave(id)
        }
      }
    }

    async function applyDocEvent(event: Extract<WorkspaceEvent, { docId: string }>) {
      const { docId } = event
      const tab = find(docId)
      if (!tab) {
        if (event.type === 'doc_deleted' && get().history.includes(docId)) {
          remap(id => id === docId ? null : id, true)
          navigationPrefs()
        }
        return
      }
      if (tab.orphaned) return
      if (event.type === 'doc_deleted' && (tab.dirty || drafts.hasPending(draftKey(docId)))) {
        flushDrafts()
        reloadRequests.delete(docId)
        queuedSaves.delete(docId)
        const key = draftKey(docId)
        const orphanedDraftRev = tab.orphanedDraftRev ?? sourceDraft(key, drafts.owner(key))?.rev
        updateTab(docId, { orphaned: true, orphanedDraftRev })
        return
      }
      if (tab.saving || tab.inline || requests.has(docId)) { pendingEvents.set(docId, event); return }
      if (event.type === 'doc_deleted') {
        remap(id => id === docId ? null : id, true)
        navigationPrefs()
        return
      }
      if (tab.document?.doc.version === event.version && !tab.externalChanged) return
      if (tab.dirty) {
        updateTab(docId, { externalChanged: true })
        if (tab.restoredFrom && !tab.localEdited && reloadRequests.has(docId)) await get().reload(docId)
        return
      }
      if (!isExternalDocId(docId)) get().notify('检测到外部变更，正在重新加载文档。')
      await get().reload(docId)
    }

    function reconcileOpenTabs() {
      return Promise.all(get().tabs.map(tab => reconcileDisk(tab.id)))
    }

    return {
      refreshWorkspace,
      api: workspaceApi(bootstrapEpoch), visibleLine: 1, cursorByDocId: {}, draftWarning: null, draftConflicts: [], draftRevision: 0,
      retryDrafts() { if (get().ready) flushDrafts() },
      keepDraft(id) {
        if (!get().ready) return
        acknowledged.add(id)
        updateTab(id, { localEdited: true })
        setConflict(id, false)
      },
      dispose() {
        if (disposed) return
        disposed = true
        disconnect()
        tasksRequest?.abort()
        clearTimeout(refreshTimer)
        clearTimeout(prefsTimer)
        workspaceRevision++
        requests.clear()
        checks.clear()
        pendingChecks.clear()
        queuedSaves.clear()
        flushDrafts()
        documentMemory.clear()
      },
      setVisibleLine(line) { if (get().visibleLine !== line) set({ visibleLine: line }) },
      setDocPrefs(id, patch) {
        if (!get().ready || isExternalDocId(id)) return
        const current = find(id)?.document
        if (!current) return
        updateTab(id, { document: { ...current, docPrefs: { ...current.docPrefs, ...patch } } })
        const epoch = bootstrapEpoch
        prefsQueue = prefsQueue.then(async () => {
          if (stale(epoch)) return
          try { await api.post('prefs/update', { docId: id, docPrefs: patch }) }
          catch (error) { reportError(epoch)(error) }
        })
      },
      captureRestore(tab, snapshotId) {
        const restoredFrom = tab.restoredFrom && { ...tab.restoredFrom }
        return { tab: { ...tab, restoredFrom }, snapshotId, drafts: drafts.list(draftKey(tab.id)) }
      },
      checkRestore(id, snapshotId, expected) {
        const tab = find(id)
        if (!tab || expected.snapshotId !== snapshotId) throw new Error('恢复目标已变化，请重新确认。')
        checkDiscardTarget(tab, expected.tab)
        // Storage events can lag behind an owner publishing a new revision.
        const live = drafts.list(draftKey(id))
        const source = expected.tab.restoredFrom
        if (live.length !== expected.drafts.length ||
            expected.drafts.some(draft => !live.some(item => sameDraft(item, draft))) ||
            (source && !live.some(item => sameDraft(item, source)))) {
          throw new Error('草稿已变化，请重新确认。')
        }
      },
      async restoreSnapshot(id, snapshotId, version, confirmEmpty, expected) {
        if (isExternalDocId(id)) throw new Error('外部文件不支持恢复快照')
        if (!get().ready) return
        const epoch = bootstrapEpoch
        if (expected) get().checkRestore(id, snapshotId, expected)
        flushDrafts()
        const tab = find(id)
        if (!tab?.document || tab.orphaned || tab.document.doc.readOnly || tab.saving || get().changingTree)
          throw new Error('当前无法恢复快照')
        if (expected) get().checkRestore(id, snapshotId, expected)
        const submitted = submittedDraft(tab)
        if (checks.has(id)) pendingChecks.add(id)
        updateTab(id, { saving: true })
        try {
          const saved = await api.post('doc/restore', { docId: id, snapshotId, version, confirmEmpty })
          if (stale(epoch)) return
          const current = find(id)
          if (!current) return
          if (current.orphaned) { updateTab(id, { saving: false }); return }
          if (expected) {
            try { get().checkRestore(id, snapshotId, expected) }
            catch {
              updateTab(id, { externalChanged: true })
              throw new Error('磁盘已恢复，但草稿已变化，已保留草稿。请重新核对。')
            }
          }
          const text = current.text === tab.text ? saved.doc.text : current.text
          const dirty = text !== saved.doc.text
          const next = { ...current, document: saved, text, baseVersion: saved.doc.version,
            editorRevision: ++sequence, dirty, localEdited: dirty, externalChanged: false, saving: false }
          updateTab(id, next)
          persistDraft(next, submitted, true)
          scheduleRefresh()
        } catch (error) {
          if (stale(epoch)) return
          updateTab(id, { saving: false })
          throw error
        } finally { if (!stale(epoch)) void finishWrite(id) }
      },
      bootstrapEpoch, ready: false, startupError: null, tauri, roots: [], tree: [], docTypes: [],
      capabilities: { nativePicker: false, revealInFinder: false },
      taskFilters: { status: 'open' }, tasks: null, tasksLoading: false, tasksError: null,
      tags: [], trash: [], trashCount: 0, trashStatus: 'idle', trashError: null, assets: [], assetSummary: emptyAssetSummary, assetsLoading: false, stars: [], recent: [], tabs: [],
      activeDocId: null, history: [], historyIndex: -1, rail: 'files', view: 'read', modeById: {},
      prefs: defaults, uiPrefs: loadUiPreferences(), modal: null, toast: null, connection: 'offline', changingTree: false, jump: null, treeFocus: null, compactPanel: null, zenMode: false,
      async bootstrap() {
        for (const tab of get().tabs) {
          if (isExternalDocId(tab.id)) void releaseExternal(tab).catch(() => {})
        }
        const epoch = ++bootstrapEpoch
        tasksRequest?.abort()
        dailyRequest = undefined
        taskWrites.clear()
        set({ bootstrapEpoch, ready: false, startupError: null })
        workspaceRevision++
        clearTimeout(refreshTimer)
        clearTimeout(prefsTimer)
        pendingPrefs = {}
        prefsQueue = Promise.resolve()
        flushDrafts()
        reloadRequests.clear()
        backlinksRequests.clear()
        pendingEvents.clear()
        checks.clear()
        pendingChecks.clear()
        suppressLegacyTreeUntil = 0
        initialResync = undefined
        documentMemory.clear()
        deferredEvents.length = 0
        queuedSaves.clear()
        set({ changingTree: false,
          tabs: [], activeDocId: null, modal: null, toast: null, jump: null, treeFocus: null,
          modeById: {}, view: 'read', assets: [], assetsLoading: false, trash: [], trashCount: 0, trashStatus: 'idle', trashError: null,
          taskFilters: { status: 'open' }, tasks: null, tasksLoading: false, tasksError: null })
        try {
          const { workspaceId, workspace, tree, docTypes, tags, trashCount, assetSummary, defaultDocId, capabilities } = await api.post('bootstrap', {})
          if (stale(epoch)) return
          acknowledged.clear()
          requests.clear()
          drafts.setWorkspace(workspaceId ?? workspace.workspaceId ?? 'default')
          retainedKeys.clear()
          const p = workspace.preferences
          const available = treeDocIds(tree)
          const availableWorkspaceDoc = (id: unknown): id is string => typeof id === 'string' && !isExternalDocId(id) && available.has(id)
          const stored = Array.isArray(p.openTabs) ? p.openTabs.filter(availableWorkspaceDoc) : null
          const noSavedTabs = stored?.length === 0 && p.lastDocId === null
          const fallback = noSavedTabs || isExternalDocId(defaultDocId) ? null : defaultDocId
          const active = availableWorkspaceDoc(p.lastDocId) ? p.lastDocId :
            stored?.at(0) ?? fallback
          const pins = new Set(Array.isArray(p.pinnedTabs) ? p.pinnedTabs.filter(availableWorkspaceDoc) : [])
          const restored = [...new Set([...(stored ?? []), ...(active ? [active] : [])])].map(id =>
            loadingTab(id, pins.has(id)))
          const tabs = [...restored.filter(tab => tab.pinned), ...restored.filter(tab => !tab.pinned)]
          hadPins = pins.size > 0
          lastWorkspaceDocId = active
          const recent = workspace.recentDocs.filter(id => !isExternalDocId(id))
          lastNavigation = JSON.stringify(navigationSnapshot(tabs, recent))
          set({
            api: workspaceApi(epoch), tree, docTypes, tags, trashCount, assetSummary: assetSummary ?? emptyAssetSummary, capabilities, ready: true, roots: workspace.roots,
            prefs: preferenceValues(p), stars: workspace.starredDocs.filter(id => !isExternalDocId(id)),
            recent,
            tabs, cursorByDocId: {}, draftConflicts: [], activeDocId: active, history: active ? [active] : [], historyIndex: active ? 0 : -1,
          })
          if (get().rail === 'tasks') void refreshTasks()
          if (get().rail === 'trash') void get().refreshTrash()
          const loading = active ? load(active) : undefined
          const resync = initialResync
          initialResync = undefined
          if (resync) void get().onEvent(resync)
          await loading
        } catch (error) {
          if (!stale(epoch)) set({ startupError: errorMessage(error) })
        }
      },
      async openDoc(id, line) { await openDocument(id, line) },
      async openExternalFiles(files, isActive = () => true) {
        if (!get().ready || disposed) return
        const epoch = bootstrapEpoch
        const errors: string[] = []
        let lastOpened: string | undefined
        for (const { path, name, docId, error, generation } of files) {
          if (stale(epoch) || !isActive()) return
          if (error || !docId || !isExternalDocId(docId)) {
            errors.push(`${path}：${error ?? '无法获取外部文件授权'}`)
            continue
          }
          const existing = find(docId)
          if (!existing) {
            const tab = liveTab({ ...loadingTab(docId), externalFile: { path, name }, externalGeneration: generation ?? undefined })
            set(state => ({ tabs: [...state.tabs, tab] }))
          } else updateTab(docId, { externalFile: { path, name }, externalGeneration: generation ?? undefined })
          await openDocument(docId)
          lastOpened = docId
        }
        if (stale(epoch) || !isActive()) return
        if (lastOpened && get().activeDocId !== lastOpened && find(lastOpened)) visit(lastOpened)
        if (errors.length) get().notify(errors.join('\n'))
      },
      async checkExternalFiles() {
        if (!get().ready || disposed) return
        await Promise.all(get().tabs.filter(tab => isExternalDocId(tab.id)).map(tab => reconcileDisk(tab.id)))
      },
      async saveUnsavedExternalFiles() {
        const epoch = bootstrapEpoch
        for (const { id } of get().tabs.filter(isUnsavedExternal)) {
          const tab = find(id)
          if (stale(epoch)) return false
          if (!tab || !isUnsavedExternal(tab)) continue
          if (!tab.document || tab.document.doc.readOnly || tab.orphaned || tab.inline || tab.saving || tab.externalChanged) {
            visit(id)
            const name = documentName(tab)
            get().notify(tab.document?.doc.readOnly ? `「${name}」为只读文件，无法保存。` :
              `无法保存「${name}」，请先处理该文件的编辑状态。`)
            return false
          }
          const saved = await get().save(id)
          if (stale(epoch)) return false
          const current = find(id)
          if (!saved || (current && (isUnsavedExternal(current) || current.externalChanged))) {
            if (current) visit(id)
            return false
          }
        }
        const unsaved = get().tabs.find(isUnsavedExternal)
        if (unsaved) visit(unsaved.id)
        return !unsaved
      },
      async releaseExternalFiles() {
        const released = new Map<string, number | undefined>()
        while (true) {
          const tabs = get().tabs.filter(tab => isExternalDocId(tab.id) &&
            (!released.has(tab.id) || released.get(tab.id) !== tab.externalGeneration))
          if (!tabs.length) return
          await Promise.all(tabs.map(releaseExternal))
          for (const tab of tabs) released.set(tab.id, tab.externalGeneration)
        }
      },
      async openDailyNote() {
        if (!get().ready) return
        if (dailyRequest) return dailyRequest
        const root = get().roots.find(root => root.id === 'default' && root.builtin && root.exists && !root.readOnly)
          ?? get().roots.find(root => root.exists && !root.readOnly)
        if (!root) return get().notify('当前没有可写目录，无法创建今日笔记')
        const epoch = bootstrapEpoch
        const rootId = root.id
        const { folderPath, name, relPath, content } = dailyNote()
        const id = `${rootId}:${relPath}`
        async function open() {
          if (stale(epoch)) return
          const result = await openDocument(id)
          if (!stale(epoch) && get().activeDocId === id && get().view === 'read' && find(id)?.document) get().setView('edit')
          return result
        }
        function checkDailyDraft() {
          const tab = find(id)
          if (tab?.dirty || tab?.orphaned || tab?.inline || tab?.saving || tab?.externalChanged ||
            get().draftConflicts.includes(id) || drafts.get(draftKey(id))) {
            throw new Error('今日笔记有未保存草稿或草稿冲突，已停止创建')
          }
        }
        async function openOrCreate() {
          const retry = treeDocIds(get().tree).has(id)
          if (retry && (await open() !== 'missing' || stale(epoch))) return
          await changeTree(async epoch => {
            if (retry) {
              const { roots, tree } = await api.post('tree', {})
              if (stale(epoch)) return
              syncRoots(roots, tree)
              writable(rootId)
            }
            const folder = get().tree.find(node => node.id === rootId)?.children
              .some(node => node.type === 'folder' && node.relPath === folderPath)
            if (!folder) {
              checkDailyDraft()
              try {
                const { tree } = await api.post('doc/folder', { rootId, name: folderPath })
                if (stale(epoch)) return
                set({ tree })
              } catch (error) {
                if (!(error instanceof ApiError && error.isConflict)) throw error
              }
            }
            if (stale(epoch)) return
            checkDailyDraft()
            try {
              const { tree } = await api.post('doc/create', { rootId, folderPath, name, content })
              if (stale(epoch)) return
              set({ tree })
            } catch (error) {
              if (!(error instanceof ApiError && error.isConflict)) throw error
              if (!retry && !stale(epoch)) {
                const { roots, tree } = await api.post('tree', {})
                if (stale(epoch)) return
                syncRoots(roots, tree)
              }
            }
            await open()
          })
        }
        dailyRequest = openOrCreate().catch(reportError(epoch)).finally(() => {
          if (!stale(epoch)) dailyRequest = undefined
        })
        return dailyRequest
      },
      async retryDoc(id) { await load(id) },
      closeTab(id) {
        const tab = find(id)
        if (!tab) return
        if (tab.saving) return get().notify('正在保存，请稍候')
        if (tab.inline) return get().notify('请先保存或取消段落编辑')
        removeTabs(new Set([id]))
      },
      requestCloseTab(id) {
        const tab = find(id)
        if (tab?.dirty && !tab.inline && !tab.saving) get().setModal({ type: 'close-tab', docId: id })
        else get().closeTab(id)
      },
      togglePin(id) {
        if (isExternalDocId(id)) return
        const tab = find(id)
        if (!tab) return
        const others = get().tabs.filter(item => item.id !== id)
        set({ tabs: [...others.filter(item => item.pinned), liveTab({ ...tab, pinned: !tab.pinned }),
          ...others.filter(item => !item.pinned)] })
        navigationPrefs()
      },
      closeTabs(id, scope) {
        const { tabs } = get()
        const position = tabs.findIndex(tab => tab.id === id)
        if (position < 0 && scope !== 'saved') return
        const candidates = tabs.filter((tab, index) => !tab.pinned &&
          (scope === 'saved' || (scope === 'others' ? tab.id !== id : index > position)))
        const kept = candidates.filter(tab => tab.dirty || tab.saving || tab.inline ||
          (scope === 'saved' && isExternalDocId(tab.id) && tab.orphaned) ||
          (!tab.document && drafts.get(draftKey(tab.id))))
        removeTabs(new Set(candidates.filter(tab => !kept.includes(tab)).map(tab => tab.id)))
        if (kept.length) get().notify(kept.some(tab => isExternalDocId(tab.id) && tab.orphaned) && scope === 'saved'
          ? '已保留原文件缺失或仍有未完成改动的标签' : '已保留有草稿或正在编辑、保存的标签')
      },
      navigate(step) {
        if (!get().ready) return
        flushDrafts()
        const { history, historyIndex, activeDocId, modeById, recent } = get()
        const index = historyIndex + (activeDocId === null && step === -1 ? 0 : step)
        const id = history[index]
        if (!id || (!activeDocId && step === 1)) return
        if (!find(id)) set(state => ({ tabs: [...state.tabs, loadingTab(id)] }))
        set({ activeDocId: id, jump: null, treeFocus: null, historyIndex: index, view: modeById[id] ?? 'read',
          recent: isExternalDocId(id) ? recent : [id, ...recent.filter(item => item !== id)].slice(0, 40) })
        if (!isExternalDocId(id)) navigationPrefs()
        if (!find(id)?.document) void load(id)
        else {
          checkDraft(id, true)
          void get().refreshBacklinks(id)
        }
      },
      edit(id, text) {
        if (!get().ready) return
        const tab = find(id)
        if (!tab?.document || tab.document.doc.readOnly || tab.text === text) return
        const { doc } = tab.document
        const dirty = !!tab.orphaned || text !== doc.text
        const next = { ...tab, text, dirty, localEdited: dirty, restoredFrom: dirty ? tab.restoredFrom : undefined,
          baseVersion: dirty ? tab.baseVersion : doc.version,
          pendingOrder: dirty ? tab.pendingOrder : undefined }
        updateTab(id, next)
        persistDraft(next, dirty ? null : submittedDraft(tab))
      },
      setCursor(id, cursor) {
        const old = find(id)?.cursor
        if (old && (old.line !== cursor.line || old.column !== cursor.column)) {
          set(state => ({ cursorByDocId: { ...state.cursorByDocId, [id]: cursor } }))
        }
      },
      jumpTo: (id, line) => set({ visibleLine: line, jump: { docId: id, line, sequence: ++sequence } }),
      setInline(id, inline) {
        if (!get().ready) return
        updateTab(id, { inline })
        if (!inline) void finishWrite(id)
      },
      async commitText(id, source, next, message, options = {}) {
        if (!get().ready) return false
        const epoch = bootstrapEpoch
        const tab = find(id)
        if (!tab?.document || tab.document.doc.readOnly || tab.externalChanged || tab.saving ||
          get().changingTree || tab.text !== source || tab.inline !== options.inline) {
          get().notify('文档状态已变化，请检查正文后重试')
          return false
        }
        if (options.inline) updateTab(id, { inline: undefined })
        if (next === source) { void finishWrite(id); return false }
        get().edit(id, next)
        if (!find(id)?.dirty) {
          if (options.order) get().setDocPrefs(id, options.order)
          void finishWrite(id)
          return false
        }
        if (options.order) updateTab(id, { pendingOrder: options.order })
        const saved = await get().save(id, options.confirmEmpty)
        if (stale(epoch)) return false
        if (saved && !find(id)?.externalChanged) get().notify(message)
        return saved
      },
      async save(id, confirmEmpty, comparedVersion) {
        if (!get().ready) return false
        const epoch = bootstrapEpoch
        flushDrafts()
        const tab = find(id)
        if (!tab?.document || tab.orphaned || tab.document.doc.readOnly) return false
        if (tab.saving) { queuedSaves.add(id); return false }
        if (!tab.dirty) return false
        if (get().changingTree) { get().notify('请等待当前文件操作完成'); return false }
        if (!tab.text.trim() && tab.document.doc.text.trim() && !confirmEmpty) { get().setModal({ type: 'save-empty', docId: id }); return false }
        const submitted = submittedDraft(tab)
        if (checks.has(id)) pendingChecks.add(id)
        updateTab(id, { saving: true, error: undefined })
        try {
          const saved = await api.post('doc/save', { docId: id, text: tab.text, version: comparedVersion ?? tab.baseVersion, confirmEmpty })
          if (stale(epoch)) return false
          if (saved.doc.docId !== id || saved.doc.text.replace(/\r\n?/g, '\n') !== tab.text.replace(/\r\n?/g, '\n')) {
            throw new Error('保存结果与提交内容不一致，请检查磁盘版本。草稿已保留。')
          }
          const current = find(id)
          if (!current) return false
          if (current.orphaned) { updateTab(id, { saving: false }); return false }
          const text = current.text === tab.text ? saved.doc.text : current.text
          const dirty = text !== saved.doc.text
          const next = {
            ...current, document: { ...saved, docPrefs: { ...saved.docPrefs, ...current.document?.docPrefs } },
            text, dirty, localEdited: dirty,
            ...(comparedVersion !== undefined ? { editorRevision: ++sequence } : {}),
            baseVersion: saved.doc.version, externalChanged: false, saving: false, pendingOrder: undefined,
          }
          updateTab(id, next)
          persistDraft(next, submitted, true)
          if (tab.pendingOrder) get().setDocPrefs(id, tab.pendingOrder)
          if (!isExternalDocId(id)) scheduleRefresh()
          return true
        } catch (error) {
          if (stale(epoch)) return false
          const conflict = error instanceof ApiError && error.isConflict
          updateTab(id, { saving: false, ...(conflict ? { externalChanged: true } : {}) })
          get().notify(conflict ? (isExternalDocId(id) ? '磁盘版本已变更，改动保留在当前窗口，请对比差异。' :
            '磁盘版本已变更，草稿已保留，请对比差异。') : errorMessage(error))
          return false
        } finally { if (!stale(epoch)) void finishWrite(id) }
      },
      async reload(id, keepDraft = true, expected) {
        if (!get().ready) return
        const epoch = bootstrapEpoch
        const start = find(id)
        if (!start || start.saving || start.orphaned) return
        if (!keepDraft && expected) checkDiscardTarget(start, expected)
        const request = Symbol()
        reloadRequests.set(id, request)
        const roots = get().roots
        try {
          const result = await api.read(id)
          if (stale(epoch)) return
          const tab = find(id)
          if (reloadRequests.get(id) !== request || !tab || tab.saving || tab.orphaned ||
              tab.document?.doc.version !== start.document?.doc.version || tab.editorRevision !== start.editorRevision) return
          if (result.doc.docId !== id) throw new Error('读取结果与请求的文档不一致。')
          const root = get().roots.find(item => item.id === result.doc.rootId)
          if (root && get().roots !== roots) result.doc = { ...result.doc, rootName: root.name, readOnly: root.readOnly }
          // Explicit discard only applies to the draft that the user confirmed.
          if (!keepDraft && expected) checkDiscardTarget(tab, expected)
          const discard = !keepDraft && tab.text === start.text
          if (discard) {
            takeOver(tab)
            warnDraft(drafts.clearSaved(draftKey(id), start.text))
            retainedKeys.delete(id)
          }
          // Revalidate after the read: the owner may have published a replacement,
          // or this window may have started editing while the disk request was in flight.
          if (keepDraft && tab.restoredFrom && !tab.localEdited && !tab.inline && !tab.orphaned) {
            const source = sourceDraft(draftKey(id), tab.restoredFrom.ownerId)
            const next = fromDocument(result, tab, source)
            updateTab(id, { ...next, restoredFrom: next.dirty ? source : undefined })
          } else if (!discard && tab.dirty) {
            updateTab(id, { document: result, editorRevision: ++sequence,
              externalChanged: tab.baseVersion !== result.doc.version })
          } else updateTab(id, fromDocument(result, tab, null))
          checkDraft(id)
        } catch (error) {
          if (!stale(epoch) && reloadRequests.get(id) === request) get().notify(errorMessage(error))
        } finally {
          if (!stale(epoch) && reloadRequests.get(id) === request) reloadRequests.delete(id)
        }
      },
      async onEvent(event) {
        if (disposed || event.type === 'heartbeat') return
        if (!get().ready) {
          if (event.type === 'resync') initialResync = event
          return
        }
        if (event.type === 'tree_changed' && !event.rootId && Date.now() < suppressLegacyTreeUntil) {
          suppressLegacyTreeUntil = 0
          return
        }
        if (event.type === 'resync') suppressLegacyTreeUntil = Date.now() + 120
        if (get().changingTree) { deferredEvents.push(event); return }
        scheduleRefresh()
        if (event.type === 'resync') { await reconcileOpenTabs(); return }
        if (event.type === 'tree_changed') return
        if (checks.has(event.docId)) {
          pendingChecks.add(event.docId)
          if (event.type === 'doc_deleted' && !find(event.docId)?.dirty) return
        }
        await applyDocEvent(event)
      },
      setConnection(connection) {
        const previous = get().connection
        set({ connection })
        if (connection === 'online' && previous === 'reconnecting') {
          scheduleRefresh()
          void reconcileOpenTabs()
        }
      },
      setRail(rail) {
        if (!get().zenMode) {
          if (isCompactWorkspace()) set({ compactPanel: 'sidebar' })
          else if (get().prefs.sidebarClosed) get().setPrefs({ sidebarClosed: false })
        }
        set({ rail })
        if (rail === 'trash') void get().refreshTrash()
        if (rail === 'assets') void get().refreshAssets().catch(reportError(bootstrapEpoch))
        if (rail === 'tasks') void refreshTasks()
      },
      setTaskFilters(patch) {
        set(state => ({ taskFilters: { ...state.taskFilters, ...patch }, tasks: null }))
        void refreshTasks()
      },
      async toggleTaskItem(item) {
        if (!get().ready) return
        const readOnly = '只读目录中的待办无法直接修改'
        if (item.readOnly) return get().notify(readOnly)
        const id = item.docId
        const epoch = bootstrapEpoch
        const protectedTab = (tab?: Tab) => tab?.dirty || tab?.externalChanged || tab?.saving || tab?.inline ||
          tab?.orphaned || get().draftConflicts.includes(id)
        const focusTask = async (draft = get().draftConflicts.includes(id)) => {
          await get().openDoc(id, item.lineNumber)
          if (!stale(epoch)) get().notify(draft ? '该文档有未保存草稿或草稿冲突，已定位到对应待办行' :
            '该文档有未保存变更，已定位到对应待办行')
        }
        const start = find(id)
        if (protectedTab(start)) return focusTask()
        if (taskWrites.has(id)) return get().notify('正在更新本篇待办，请稍候')
        taskWrites.add(id)
        try {
          const disk = start ? null : await api.read(id)
          if (stale(epoch)) return
          const tab = find(id)
          if (protectedTab(tab)) return await focusTask()
          if (disk) {
            drafts.matchLegacy(draftKey(id), disk.doc.version)
            const { conflict, draft } = drafts.recovery(draftKey(id), disk.doc.text)
            if (draft || conflict) return await focusTask(true)
          }
          if (get().changingTree) return get().notify('请等待当前文件操作完成')
          const source = tab?.document ?? disk
          if (!source) return get().notify('文档正在加载，请稍后重试')
          if (source.doc.readOnly) {
            get().notify(readOnly)
          } else {
            const text = tab?.document ? tab.text : source.doc.text
            const next = toggleTask(text, item.lineNumber, item)
            const { draft, conflict } = drafts.recovery(draftKey(id), source.doc.text)
            if (draft || conflict || protectedTab(find(id))) return await focusTask(true)
            if (source.doc.docId !== id || source.doc.kind !== 'markdown' || next === text) {
              get().notify('待办所在行已变化，请确认刷新后的列表')
            } else if (tab?.document) {
              get().edit(id, next)
              await get().save(id)
            } else {
              const { doc } = await api.post('doc/save', { docId: id, text: next, version: source.doc.version })
              if (!stale(epoch) && find(id)) {
                void get().onEvent({ type: 'doc_changed', docId: id, rootId: doc.rootId, version: doc.version, mtimeMs: doc.mtimeMs })
              }
            }
          }
        } catch (error) {
          if (!stale(epoch)) get().notify(error instanceof ApiError && error.isConflict
            ? '磁盘版本已变更，请确认刷新后的待办列表' : errorMessage(error))
        } finally {
          if (!stale(epoch)) {
            taskWrites.delete(id)
            void refreshTasks()
          }
        }
      },
      focusFolder(treeFocus) { get().setRail('files'); set({ treeFocus: { ...treeFocus } }) },
      closeCompactPanel: () => set({ compactPanel: null }),
      setZenMode: zenMode => set({ zenMode }),
      toggleZenMode: () => get().setZenMode(!get().zenMode),
      togglePanel(panel) {
        if (get().zenMode) return
        if (isCompactWorkspace()) set(state => ({ compactPanel: state.compactPanel === panel ? null : panel }))
        else if (panel === 'sidebar') get().setPrefs({ sidebarClosed: !get().prefs.sidebarClosed })
        else get().setPrefs({ outlineOpen: !get().prefs.outlineOpen })
      },
      assetUrl(id, path) {
        const url = api.assetUrl(id, path)
        const generation = isExternalDocId(id) ? find(id)?.externalGeneration : undefined
        // A reopened external grant needs a fresh image even when its path and document text match.
        return generation === undefined ? url : url + '&generation=' + generation
      },
      assetRawUrl: api.assetRawUrl,
      async readImage(id, path) { return (await api.readImage(id, path)).image },
      readDisk: api.read,
      useDiskVersion(id, result) {
        if (!get().ready) return
        const tab = find(id)
        if (!tab?.dirty || tab.saving || tab.document?.doc.readOnly || result.doc.docId !== id || result.doc.readOnly) return
        const next = {
          ...tab, document: result, baseVersion: result.doc.version,
          editorRevision: ++sequence, dirty: tab.text !== result.doc.text, externalChanged: false,
        }
        updateTab(id, next)
        persistDraft(next)
      },
      setView(view) {
        const id = get().activeDocId
        if (id) set(state => ({ view, modeById: { ...state.modeById, [id]: view } }))
      },
      setModal(modal) {
        if ((modal?.type === 'history' || modal?.type === 'save-as' || modal?.type === 'discard-orphan') &&
            isExternalDocId(modal.docId)) return
        if ((modal?.type === 'rename' || modal?.type === 'move' || modal?.type === 'delete') &&
            isExternalDocId(modal.target.docId)) return
        set({ modal })
      },
      notify: message => set({ toast: { id: ++sequence, message } }),
      clearToast: id => { if (get().toast?.id === id) set({ toast: null }) },
      setPrefs(patch) {
        if (!get().ready) return
        set(state => ({ prefs: { ...state.prefs, ...patch } }))
        queuePrefs({ preferences: patch })
      },
      setUiPrefs(patch) {
        const uiPrefs = { ...get().uiPrefs, ...patch }
        set({ uiPrefs })
        try { saveUiPreferences(uiPrefs) }
        catch { get().notify('无法保存本机偏好，本次会话仍可使用。') }
      },
      listDrafts: () => get().ready ? drafts.list() : [],
      listLegacyDrafts: drafts.legacyRecords,
      claimLegacyDraft(draft) {
        if (!get().ready) return
        warnDraft(drafts.claimLegacy(draft))
        draftsChanged()
        checkDraft(draft.docId, true)
      },
      discardOrphan(id, expected) {
        if (!get().ready) return
        const tab = find(id)
        if (!tab?.orphaned || tab.saving || tab.inline) return
        if (expected) checkDiscardTarget(tab, expected)
        const key = draftKey(id)
        const session = drafts.owner(key)
        for (const draft of drafts.list()) {
          if (draft.ownerId !== session) continue
          // The same path can be reused. Revisions are unique within this session,
          // including across chained moves. A move may also precede doc_deleted.
          const moved = tab.orphanedDraftRev !== undefined
            ? draft.movedFromDocId && draft.rev === tab.orphanedDraftRev
            : draft.movedFromDocId === key && draft.text === tab.text && draft.baseVersion === tab.baseVersion
          if (draft.docId !== key && !moved) continue
          const result = drafts.removeIfSame(draft)
          warnDraft(result)
          if (result !== 'stored') return
        }
        retainedKeys.delete(id)
        draftsChanged()
        removeTabs(new Set([id]))
      },
      async openDraft(draft) {
        if (!get().ready) return
        const epoch = bootstrapEpoch
        const id = [...retainedKeys].find(([, key]) => key === draft.docId)?.[0] ?? draft.docId
        if (!drafts.contains(draft)) throw new Error('草稿已变化，请重新选择。')
        const before = find(id)
        await get().openDoc(id)
        if (stale(epoch)) return
        const tab = find(id)
        if (tab?.orphaned) throw new Error('原文件已被移动或删除，请复制内容或另存为。')
        if (!tab?.document) throw new Error(tab?.error ?? '无法打开草稿所在的文档。')
        if (tab.inline || tab.saving || (before?.document && before.text !== tab.text && draft.text !== tab.text) || !drafts.contains(draft)) {
          throw new Error('文档或草稿已变化，请重新选择。')
        }
        if (tab.dirty && tab.text !== draft.text) {
          const status = drafts.preserveBeforeSwitch(draft.docId, {
            text: tab.text, baseVersion: tab.baseVersion, label: documentName(tab),
          })
          warnDraft(status)
          if (status !== 'stored') throw new Error('请先保存当前草稿，再切换版本。')
        }
        const restoredFrom = tab.restoredFrom && sameDraft(tab.restoredFrom, draft) ? tab.restoredFrom : undefined
        updateTab(id, { ...fromDocument(tab.document, tab, draft), restoredFrom })
        get().keepDraft(id)
        if (get().activeDocId === id) get().setView('edit')
      },
      async discardDraft(draft) {
        if (!get().ready) return
        const epoch = bootstrapEpoch
        if (draft.legacyKey) {
          drafts.discardLegacy(draft)
          draftsChanged()
          return
        }
        const id = [...retainedKeys].find(([, key]) => key === draft.docId)?.[0] ?? draft.docId
        const tab = find(id)
        const restore = tab?.dirty && tab.text === draft.text
        const ensureUnchanged = () => {
          const current = find(id)
          if (!drafts.contains(draft) || current?.saving || current?.inline ||
            (!current?.document && requests.has(id)) ||
            (restore && (current?.text !== tab.text || current?.document?.doc !== tab.document?.doc))) {
            throw new Error('文档或草稿已变化，请重新确认。')
          }
        }
        ensureUnchanged()
        let disk = null
        if (restore && !tab.orphaned) {
          try { disk = await api.read(id) }
          catch (error) {
            if (stale(epoch)) return
            if (!(error instanceof ApiError && error.status === 404)) throw error
          }
          if (stale(epoch)) return
        }
        ensureUnchanged()
        if (drafts.removeIfSame(draft) !== 'stored') throw new Error('无法清除本地草稿。')
        if ((restore && !disk) || (!tab?.document && tab?.error)) {
          removeTabs(new Set([id]))
          retainedKeys.delete(id)
        } else if (disk) {
          updateTab(id, fromDocument(disk, find(id)!, null))
          retainedKeys.delete(id)
        }
        draftsChanged()
        checkDraft(id)
        warnDraft('stored')
        get().notify('已丢弃本地草稿')
      },
      toggleStar(id) {
        if (!get().ready || isExternalDocId(id)) return
        const stars = get().stars
        const next = stars.includes(id) ? stars.filter(star => star !== id) : [...stars, id]
        set({ stars: next })
        queuePrefs({ starredDocs: next })
      },
      search: (query, signal) => api.post('search', query, signal),
      refreshTrash: () => readTrash(true),
      async refreshAssets() {
        const epoch = bootstrapEpoch
        set({ assetsLoading: true })
        try {
          const { items, summary } = await api.post('assets/list', {})
          if (stale(epoch)) return
          set({ assets: items, assetSummary: summary })
        } finally {
          if (!stale(epoch)) set({ assetsLoading: false })
        }
      },
      async trashAssets(ids, force = false) {
        if (!get().ready) return
        const epoch = bootstrapEpoch
        const res = await api.post('assets/trash', { ids, force })
        if (stale(epoch)) return
        set({ assetSummary: res.summary })
        await get().refreshAssets()
        if (stale(epoch)) return
        get().notify(res.affectedCount ? `已将 ${res.affectedCount} 张图片移入图片回收站` : '没有可移入的图片')
      },
      async restoreAssets(ids) {
        if (!get().ready) return
        const epoch = bootstrapEpoch
        const res = await api.post('assets/restore', { ids })
        if (stale(epoch)) return
        set({ assetSummary: res.summary })
        await get().refreshAssets()
        if (stale(epoch)) return
        get().notify(res.affectedCount ? `已恢复 ${res.affectedCount} 张图片` : '没有可恢复的图片')
      },
      async deleteAssets(ids) {
        if (!get().ready) return
        const epoch = bootstrapEpoch
        const protectedIds = new Set(activeDraftAssetIds())
        if (ids.some(id => protectedIds.has(id))) throw new Error('图片仍被本地草稿引用，已取消删除。')
        const res = await api.post('assets/delete', { ids })
        if (stale(epoch)) return
        set({ assetSummary: res.summary })
        await get().refreshAssets()
        if (stale(epoch)) return
        if (res.affectedCount) {
          get().notify(`已彻底删除 ${res.affectedCount} 张图片，释放 ${formatBytes(res.freedBytes ?? 0)}`)
        }
      },
      async cleanupAssets(mode) {
        if (!get().ready) return
        const epoch = bootstrapEpoch
        const excludeIds = activeDraftAssetIds()
        const res = await api.post('assets/cleanup', excludeIds.length ? { mode, excludeIds } : { mode })
        if (stale(epoch)) return
        set({ assetSummary: res.summary })
        await get().refreshAssets()
        if (stale(epoch)) return
        if (mode === 'trash_unreferenced') {
          get().notify(res.affectedCount
            ? `已将 ${res.affectedCount} 张未引用图片移入回收站（${formatBytes(res.freedBytes ?? 0)}）`
            : '当前没有可清理的未引用图片')
        } else if (res.summary.trashedCount) {
          get().notify(`已删除 ${res.affectedCount} 张图片，保留 ${res.summary.trashedCount} 张草稿引用的图片`)
        } else {
          get().notify(res.affectedCount
            ? `已清空图片回收站，共删除 ${res.affectedCount} 张，释放 ${formatBytes(res.freedBytes ?? 0)}`
            : '图片回收站已为空')
        }
      },
      async refreshBacklinks(id) {
        if (isExternalDocId(id)) return
        const epoch = bootstrapEpoch
        const document = find(id)?.document
        if (!document) return
        const request = Symbol()
        backlinksRequests.set(id, request)
        try {
          const { backlinks } = await api.post('doc/backlinks', { docId: id })
          if (stale(epoch)) return
          const current = find(id)?.document
          if (backlinksRequests.get(id) !== request || current?.doc !== document.doc) return
          updateTab(id, { document: { ...current, backlinks } })
        } catch (error) {
          if (!stale(epoch) && !(error instanceof ApiError && error.status === 404)) get().notify(errorMessage(error))
        } finally {
          if (!stale(epoch) && backlinksRequests.get(id) === request) backlinksRequests.delete(id)
        }
      },
      async resolveLink(id, target) {
        if (isExternalDocId(id)) {
          const tab = find(id)
          if (!tab?.document) return
          const heading = target.startsWith('#') && parseOutline(tab.text, tab.document.doc.kind).find(section => section.text === target.slice(1))
          if (heading) get().jumpTo(id, heading.line)
          else get().notify('找不到链接指向的文档')
          return
        }
        const epoch = bootstrapEpoch
        try {
          const result = await api.post('doc/resolve-link', { target, fromDocId: id })
          if (stale(epoch) || get().activeDocId !== id) return
          const [name, section] = target.split('#')
          const destination = name ? result.resolvedDocId : id
          if (destination) {
            await get().openDoc(destination)
            if (stale(epoch)) return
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
        } catch (error) { reportError(epoch)(error) }
      },
      async mount(path, name, readOnly) {
        await changeTree(async epoch => {
          const { roots, tree } = await api.post('roots/add', { path, name: name || undefined, readOnly })
          if (stale(epoch)) return
          set({ roots, tree })
          get().setRail('files')
        })
      },
      async updateRoot(patch) {
        await changeTree(async epoch => {
          const { roots, tree } = await api.updateRoot(patch)
          if (stale(epoch)) return
          syncRoots(roots, tree)
        })
      },
      async unmount(rootId) {
        await changeTree(async epoch => {
          const result = await api.post('roots/remove', { rootId })
          if (stale(epoch)) return
          set(result)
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
      async create(target, name, folder, content, saveAs) {
        writable(target.rootId)
        const submitted = saveAs?.orphaned && orphanSource(saveAs)
        await changeTree(async epoch => {
          if (folder) {
            const { tree } = await api.post('doc/folder', { rootId: target.rootId, parentPath: target.folderPath, name })
            if (stale(epoch)) return
            set({ tree, treeFocus: { rootId: target.rootId, folderPath: target.folderPath } })
          } else {
            const { doc, tree } = await api.post('doc/create', { rootId: target.rootId, folderPath: target.folderPath, name, content })
            if (stale(epoch)) return
            set({ tree })
            if (saveAs?.orphaned && doc.docId === saveAs.id && doc.text === saveAs.text) {
              const current = find(doc.docId)
              if (current?.document && current.orphaned) {
                checkDiscardTarget(current, saveAs)
                if (submitted) warnDraft(drafts.removeIfSame(submitted))
                retainedKeys.delete(doc.docId)
                updateTab(doc.docId, fromDocument({ ...current.document, doc }, current))
                checkDraft(doc.docId, false, true)
              }
            }
            await get().openDoc(doc.docId)
            if (stale(epoch)) return
            if (get().activeDocId === doc.docId) get().setView('edit')
          }
        })
      },
      async rename(target, name) {
        if (isExternalDocId(target.docId)) throw new Error('外部文件不支持重命名')
        if (target.root) return get().updateRoot({ rootId: target.rootId, name })
        writable(target.rootId)
        await changeTree(async epoch => {
          const prefix = `${target.rootId}:`
          if (target.docId) {
            const normalized = name.includes('.') ? name : name + '.md'
            confirmDestination(target.docId, prefix + joinPath(parentPath(idPath(target.docId)), normalized), false)
            const { tree, doc, oldDocId, moved } = await api.post('doc/rename', { docId: target.docId, newName: name })
            if (stale(epoch)) return
            set({ tree })
            if (moved) changePaths(oldDocId, doc.docId, false, doc)
          } else {
            const from = prefix + target.folderPath + '/'
            confirmDestination(from, prefix + joinPath(parentPath(target.folderPath), name) + '/', true)
            const { tree, folderPath, moved } = await api.post('folder/rename', {
              rootId: target.rootId, folderPath: target.folderPath, newName: name,
            })
            if (stale(epoch)) return
            set({ tree })
            if (moved) changePaths(from, prefix + folderPath + '/', true)
          }
        })
      },
      async move(target, destination) {
        if (isExternalDocId(target.docId)) throw new Error('外部文件不支持移动')
        writable(target.rootId)
        if (target.rootId !== destination.rootId) throw new Error('只能在同一挂载目录内移动')
        if (!target.docId && (destination.folderPath === target.folderPath ||
          destination.folderPath.startsWith(target.folderPath + '/'))) throw new Error('不能移动到自身或子目录')
        await changeTree(async epoch => {
          const prefix = `${target.rootId}:`
          const next = prefix + joinPath(destination.folderPath, target.name)
          if (target.docId) {
            confirmDestination(target.docId, next, false)
            const { tree, doc, oldDocId, moved } = await api.post('doc/move', { docId: target.docId, targetFolder: destination.folderPath })
            if (stale(epoch)) return
            set({ tree })
            if (moved) changePaths(oldDocId, doc.docId, false, doc)
          } else {
            const from = prefix + target.folderPath + '/'
            confirmDestination(from, next + '/', true)
            const { tree, folderPath, moved } = await api.post('folder/move', {
              rootId: target.rootId, folderPath: target.folderPath, targetFolder: destination.folderPath,
            })
            if (stale(epoch)) return
            set({ tree })
            if (moved) changePaths(from, prefix + folderPath + '/', true)
          }
        })
      },
      async remove(target) {
        if (isExternalDocId(target.docId)) throw new Error('外部文件不支持删除')
        writable(target.rootId)
        await changeTree(async epoch => {
          if (target.docId) {
            const version = find(target.docId)?.document?.doc.version ?? (await api.read(target.docId)).doc.version
            if (stale(epoch)) return
            const { tree, deletedDocId, trashItem } = await api.post('doc/delete', { docId: target.docId, version })
            if (stale(epoch)) return
            set(state => ({ tree, trash: [trashItem, ...state.trash], trashCount: state.trashCount + 1 }))
            changePaths(deletedDocId, null, false)
          } else {
            const { tree, deletedFolderPath, trashItem } = await api.post('folder/delete', { rootId: target.rootId, folderPath: target.folderPath })
            if (stale(epoch)) return
            set(state => ({ tree, trash: [trashItem, ...state.trash], trashCount: state.trashCount + 1 }))
            changePaths(`${target.rootId}:${deletedFolderPath}/`, null, true)
          }
        })
      },
      async restoreTrash(request) {
        if (!get().ready) return
        const epoch = bootstrapEpoch
        await changeTree(async epoch => {
          const { tree, trashCount } = await api.post('trash/restore', request)
          if (stale(epoch)) return
          set(state => ({ tree, trashCount, trash: state.trash.filter(item => item.id !== request.id) }))
        })
        if (!stale(epoch)) get().notify('已恢复')
      },
      async purgeTrash(id) {
        if (!get().ready) return
        const epoch = bootstrapEpoch
        let recycled = 0
        let warning: string | undefined
        await changeTree(async epoch => {
          const result = id ? await api.post('trash/delete', { id }) : await api.post('trash/empty', {})
          if (stale(epoch)) return
          recycled = result.recycledAssets ?? 0
          warning = result.recycleWarning
          set(state => ({ trashCount: result.trashCount, trash: id ? state.trash.filter(item => item.id !== id) : [] }))
        })
        if (stale(epoch)) return
        if (warning) get().notify(`已彻底删除。自动回收图片时出现问题：${warning}`)
        else if (recycled > 0) get().notify(`已彻底删除，并自动将 ${recycled} 张无引用图片移入图片回收站`)
        if (recycled > 0) void get().refreshAssets().catch(() => {})
      },
    }
  })
  const stopAutoSave = installAutoSave(store)
  const flush = store.getState().retryDrafts
  const onVisibility = () => { if (document.visibilityState === 'hidden') flush() }
  window.addEventListener('pagehide', flush)
  window.addEventListener('beforeunload', flush)
  document.addEventListener('visibilitychange', onVisibility)
  disconnect = () => {
    unwatch()
    stopAutoSave()
    window.removeEventListener('pagehide', flush)
    window.removeEventListener('beforeunload', flush)
    document.removeEventListener('visibilitychange', onVisibility)
  }
  return Object.assign(store, { documentMemory, dispose: store.getState().dispose })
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
