import { isExternalDocId } from '../types/api'

export const draftPrefix = 'kb.draft.v2.'
const legacyPrefixes = [draftPrefix, 'folio:draft:v1:', 'folio:draft:']
const namespace = 'folio:draft:v2:'

export interface Draft {
  workspaceId?: string
  legacyKey?: string
  storageKey?: string
  movedFromDocId?: string
  docId: string
  text: string
  baseVersion: string
  updatedAt: number
  label: string
  ownerId?: string
  rev?: number
}
type DraftContent = Pick<Draft, 'text' | 'baseVersion'> & Partial<Pick<Draft, 'updatedAt' | 'label'>>
export type DraftResult = 'stored' | 'quota' | 'unavailable'

function parse(raw: string | null, workspaceId: string): Draft | null {
  if (!raw) return null
  try {
    const item = JSON.parse(raw) as Partial<Draft>
    if (typeof item?.docId !== 'string' || isExternalDocId(item.docId) || typeof item.text !== 'string' || typeof item.baseVersion !== 'string' ||
        (item.workspaceId && item.workspaceId !== workspaceId)) return null
    return { workspaceId: item.workspaceId, docId: item.docId, text: item.text, baseVersion: item.baseVersion, updatedAt: item.updatedAt ?? 0,
      label: item.label ?? '', ownerId: typeof item.ownerId === 'string' ? item.ownerId : undefined,
      rev: typeof item.rev === 'number' && Number.isSafeInteger(item.rev) && item.rev >= 0 ? item.rev : undefined,
      movedFromDocId: typeof item.movedFromDocId === 'string' ? item.movedFromDocId : undefined }
  } catch { return null }
}

export function sameDraft(a: Draft | null, b: Draft) {
  return a?.docId === b.docId && a.legacyKey === b.legacyKey && a.label === b.label &&
    a.workspaceId === b.workspaceId && a.ownerId === b.ownerId && a.rev === b.rev &&
    a.updatedAt === b.updatedAt && a.baseVersion === b.baseVersion && a.text === b.text
}

export function createDraftStore(storage?: Storage | null) {
  if (storage === undefined) {
    try { storage = globalThis.localStorage } catch { storage = null }
  }
  const windowId = crypto.randomUUID()
  let workspaceId = 'default'
  let bound = false
  let rev = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let onFlush: ((result: DraftResult, ids: string[]) => void) | undefined
  const pending = new Map<string, Draft>()
  const migrating = new Map<string, { oldKey: string; raw: string }>()
  const sessions = new Map<string, string>()
  const prefix = () => namespace + encodeURIComponent(workspaceId) + ':'
  const owner = (id: string) => sessions.get(id) ?? windowId
  // Debounce by session and document, but publish each revision at a distinct address.
  const slot = (id: string, session = owner(id)) => prefix() + session + ':' + encodeURIComponent(id)
  const revisionKey = (id: string, session: string, revision: number) =>
    prefix() + session + ':' + revision + ':' + encodeURIComponent(id)
  function keyFor(id: string, session = owner(id)) {
    return list(id).find(item => item.ownerId === session)?.storageKey ?? revisionKey(id, session, rev + 1)
  }
  function matchesKey(key: string, draft: Draft) {
    return !!draft.ownerId && (key === slot(draft.docId, draft.ownerId) ||
      (draft.rev !== undefined && key === revisionKey(draft.docId, draft.ownerId, draft.rev)))
  }
  function removeOlder(draft: Draft) {
    if (!storage || draft.ownerId !== owner(draft.docId) || draft.rev === undefined) return
    const start = prefix() + draft.ownerId + ':'
    const suffix = ':' + encodeURIComponent(draft.docId)
    const older: string[] = []
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i)
      if (!key?.startsWith(start) || !key.endsWith(suffix)) continue
      const version = key.slice(start.length, -suffix.length)
      if (/^\d+$/.test(version) && Number(version) < draft.rev) older.push(key)
    }
    for (const key of older) storage.removeItem(key)
  }
  function setWorkspace(id: string) {
    bound = true
    if (id === workspaceId) return
    flush()
    sessions.clear()
    workspaceId = id
  }
  function write(key: string, draft: Draft): DraftResult {
    try {
      if (!storage) return 'unavailable'
      const { storageKey, ...record } = draft
      if (!storageKey) return 'unavailable'
      storage.setItem(storageKey, JSON.stringify(record))
      // Never retire the last durable copy until setItem has succeeded.
      removeOlder(draft)
      pending.delete(key)
      const source = migrating.get(key)
      if (source && storage.getItem(source.oldKey) === source.raw) storage.removeItem(source.oldKey)
      migrating.delete(key)
      return 'stored'
    } catch (error) {
      return typeof error === 'object' && error !== null && 'name' in error && error.name === 'QuotaExceededError' ? 'quota' : 'unavailable'
    }
  }
  function enqueue(id: string, content: DraftContent) {
    const ownerId = owner(id)
    const storageKey = revisionKey(id, ownerId, ++rev)
    const draft: Draft = { workspaceId, docId: id, text: content.text, baseVersion: content.baseVersion,
      ownerId, rev, storageKey, updatedAt: content.updatedAt ?? Date.now(), label: content.label ?? '' }
    pending.set(slot(id), draft)
    return draft
  }
  function set(id: string, content: DraftContent) {
    if (isExternalDocId(id)) return 'stored'
    return write(slot(id), enqueue(id, content))
  }
  function scheduleWrite(id: string, content: DraftContent, report?: (result: DraftResult, ids: string[]) => void) {
    if (isExternalDocId(id)) return 'stored'
    enqueue(id, content)
    clearTimeout(timer)
    onFlush = report
    timer = setTimeout(flush, 300)
    return storage ? 'stored' : 'unavailable'
  }
  function flush(): DraftResult {
    clearTimeout(timer)
    let result: DraftResult = 'stored'
    const ids: string[] = []
    for (const [key, draft] of pending) {
      if (!key.startsWith(prefix())) continue
      ids.push(draft.docId)
      const status = write(key, draft)
      if (status !== 'stored') result = status
    }
    const report = onFlush
    if (!hasPending()) onFlush = undefined
    report?.(result, ids)
    return result
  }
  function hasPending(id?: string) {
    for (const [key, draft] of pending) {
      if (key.startsWith(prefix()) && (!id || id === draft.docId)) return true
    }
    return false
  }

  function legacyRecords(id?: string) {
    const records: Draft[] = []
    try {
      for (let i = 0; storage && i < storage.length; i++) {
        const key = storage.key(i)
        if (!key || key.startsWith(namespace)) continue
        const prefix = legacyPrefixes.find(p => key.startsWith(p))
        if (!prefix || (id && key !== prefix + id)) continue
        const draft = parse(storage.getItem(key), workspaceId)
        if (draft && key === prefix + draft.docId && !draft.workspaceId) records.push({ ...draft, legacyKey: key })
      }
    } catch { /* Storage may be unavailable. */ }
    return records
  }
  function migrate(id: string, keys: Set<string>, version?: string, selected?: Draft) {
    if (!storage) return
    for (const [index, legacy] of legacyPrefixes.entries()) {
      const oldKey = legacy + id
      const raw = storage.getItem(oldKey)
      if (!raw) continue
      const item = parse(raw, workspaceId)
      if (!item || item.docId !== id) continue
      if (selected && !sameDraft({ ...item, legacyKey: oldKey }, selected)) continue
      if (!item.workspaceId && !selected && (!version || item.baseVersion !== version)) continue
      const ownerId = 'legacy-' + index
      const key = slot(id, ownerId)
      const storageKey = revisionKey(id, ownerId, item.rev ?? 0)
      const draft = { ...item, workspaceId, ownerId, rev: item.rev ?? 0, storageKey }
      const destination = storage.getItem(storageKey) ?? storage.getItem(key)
      if (destination && !sameDraft(parse(destination, workspaceId), draft)) continue
      const existing = pending.get(key)
      if (existing && !sameDraft(existing, draft)) continue
      keys.add(storageKey)
      if (migrating.has(key)) continue
      migrating.set(key, { oldKey, raw })
      pending.set(key, draft)
      write(key, draft)
    }
  }
  function claimLegacy(draft: Draft) {
    const keys = new Set<string>()
    if (draft.legacyKey && !draft.workspaceId) migrate(draft.docId, keys, undefined, draft)
    if (!keys.size) throw new Error('旧草稿已变化或目标已有其他草稿，请重新选择。')
    return flush()
  }
  function discardLegacy(draft: Draft) {
    const key = draft.legacyKey
    if (!storage || !key || !legacyRecords(draft.docId).some(item => sameDraft(item, draft))) {
      throw new Error('旧草稿已变化，请重新确认。')
    }
    storage.removeItem(key)
    for (const [target, source] of migrating) {
      if (source.oldKey === key) {
        migrating.delete(target)
        pending.delete(target)
      }
    }
  }
  function matchLegacy(id: string, version: string) {
    try { migrate(id, new Set(), version) } catch { /* Preserve the original on storage failure. */ }
  }
  function list(id?: string, skipOwner?: string): Draft[] {
    if (isExternalDocId(id)) return []
    const keys = new Set<string>()
    const legacyIds = new Set<string>()
    const suffix = id && ':' + encodeURIComponent(id)
    const matches = (key: string) => key.startsWith(prefix()) && (!suffix || key.endsWith(suffix)) &&
      (!skipOwner || !key.startsWith(prefix() + skipOwner + ':'))
    try {
      for (let i = 0; storage && i < storage.length; i++) {
        const key = storage.key(i)
        if (!key) continue
        if (matches(key)) keys.add(key)
        else if (!id && !key.startsWith(namespace)) {
          const legacy = legacyPrefixes.find(p => key.startsWith(p))
          if (legacy) legacyIds.add(key.slice(legacy.length))
        }
      }
      for (const docId of id ? [id] : legacyIds) migrate(docId, keys)
    } catch { /* Keep memory-only drafts accessible. */ }
    const latest = new Map<string, Draft>()
    function consider(draft: Draft) {
      const key = slot(draft.docId, draft.ownerId)
      const previous = latest.get(key)
      const order = (draft.rev ?? 0) - (previous?.rev ?? 0)
      if (!previous || order > 0 || (order === 0 && draft.storageKey !== key)) latest.set(key, draft)
    }
    for (const key of keys) {
      try {
        const draft = parse(storage?.getItem(key) ?? null, workspaceId)
        if (draft?.workspaceId === workspaceId && matchesKey(key, draft)) consider({ ...draft, storageKey: key })
      } catch { /* Storage access can be denied at runtime. */ }
    }
    for (const [key, draft] of pending) if (matches(key)) consider(draft)
    return [...latest.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  }
  function get(id: string): Draft | null {
    const versions = list(id)
    const current = versions.find(d => d.ownerId === owner(id)) ?? versions[0]
    return current ?? (bound ? null : legacyRecords(id)[0] ?? null)
  }
  function recovery(id: string, disk: string, current = disk) {
    // A dirty tab already holds the current session's text. Avoid parsing it again after each flush.
    const versions = list(id, current === disk ? undefined : owner(id)).filter(item => item.text !== disk)
    const reference = current === disk ? versions[0]?.text : current
    const conflict = versions.some(item => item.text !== reference)
    const mine = versions.find(item => item.ownerId === owner(id))
    return { conflict, single: versions.length === 1, draft: mine ?? (conflict ? null : versions[0] ?? null) }
  }
  function contains(draft: Draft) {
    return list(draft.docId).some(item => sameDraft(item, draft))
  }
  function remove(id: string, session = owner(id)): DraftResult {
    const draft = list(id).find(item => item.ownerId === session)
    return draft ? removeIfSame(draft) : 'stored'
  }
  function removeIfSame(draft: Draft): DraftResult {
    const { storageKey, ownerId, docId } = draft
    if (draft.workspaceId !== workspaceId || !ownerId || !storageKey || !matchesKey(storageKey, draft)) return 'stored'
    const key = slot(docId, ownerId)
    try {
      if (!storage) return 'unavailable'
      const current = pending.get(key)
      if (current && sameDraft(current, draft)) {
        const source = migrating.get(key)
        if (source && storage.getItem(source.oldKey) === source.raw) storage.removeItem(source.oldKey)
        removeOlder(draft)
        migrating.delete(key)
        pending.delete(key)
      }
      // A concurrent writer may advance after this read. Never resolve its latest key here.
      if (sameDraft(parse(storage.getItem(storageKey), workspaceId), draft)) storage.removeItem(storageKey)
      return 'stored'
    } catch { return 'unavailable' }
  }
  function clearSaved(id: string, text: string, submitted?: Draft | null): DraftResult {
    // Standalone legacy tools can explicitly clear exact saved content before
    // binding a workspace. A workbench never modifies unowned records here.
    if (!bound) {
      for (const draft of legacyRecords(id)) if (draft.text === text) discardLegacy(draft)
    }
    const versions = list(id)
    for (const draft of versions) {
      if (draft.ownerId !== owner(id)) continue
      if (draft.text === text || (submitted && sameDraft(draft, submitted))) {
        const result = removeIfSame(draft)
        if (result !== 'stored') return result
      }
    }
    return 'stored'
  }
  function move(oldId: string, newId: string): DraftResult | { ok: false; reason: 'conflict' } {
    if (isExternalDocId(oldId) || isExternalDocId(newId)) return 'stored'
    if (oldId === newId) return 'stored'
    flush()
    if (get(newId)) return { ok: false, reason: 'conflict' }
    // A standalone rename keeps the original unscoped namespace and identity.
    if (!bound && storage) {
      for (const { legacyKey, ...item } of legacyRecords(oldId)) {
        if (!legacyKey) continue
        const target = legacyKey.slice(0, -oldId.length) + newId
        if (storage.getItem(target)) return { ok: false, reason: 'conflict' }
        storage.setItem(target, JSON.stringify({ ...item, docId: newId }))
        discardLegacy({ ...item, legacyKey })
      }
    }
    let result: DraftResult = 'stored'
    for (const draft of list(oldId)) {
      if (!draft.ownerId) continue
      const next = { ...draft, docId: newId, movedFromDocId: oldId, rev: draft.rev ?? 0,
        storageKey: revisionKey(newId, draft.ownerId, draft.rev ?? 0) }
      const key = slot(newId, draft.ownerId)
      pending.set(key, next)
      const status = write(key, next)
      if (status !== 'stored') {
        // Keep a durable source until the destination has been written.
        pending.delete(slot(oldId, draft.ownerId))
        result = status
      } else removeIfSame(draft)
    }
    if (sessions.has(oldId)) sessions.set(newId, owner(oldId))
    sessions.delete(oldId)
    return result
  }
  function watch(onChange: (id: string, draft: Draft | null, ownerId?: string) => void) {
    const listener = (event: StorageEvent) => {
      const key = event.key
      if (!key || (event.storageArea && event.storageArea !== storage)) return
      if (key.startsWith(namespace) && !key.startsWith(prefix())) return
      if (!legacyPrefixes.some(p => key.startsWith(p))) return
      if (!event.newValue && !event.oldValue && key.startsWith(prefix())) {
        const parts = key.slice(prefix().length).split(':')
        const session = parts[0], encoded = parts.at(-1)
        if (!session || !encoded) return
        let id: string
        try { id = decodeURIComponent(encoded) } catch { return }
        if (key === slot(id, session) || key === revisionKey(id, session, Number(parts[1]))) onChange(id, null, session)
        return
      }
      const draft = parse(event.newValue ?? event.oldValue, workspaceId)
      if (!draft || !draft.workspaceId || (event.newValue && draft.ownerId === owner(draft.docId))) return
      if (!matchesKey(key, draft) && !legacyPrefixes.some(p => key === p + draft.docId)) return
      onChange(draft.docId, event.newValue ? draft : null, draft.ownerId)
    }
    window.addEventListener('storage', listener)
    return () => window.removeEventListener('storage', listener)
  }
  // After switching versions, further typing must not overwrite the version we just left.
  function preserveBeforeSwitch(id: string, current: DraftContent): DraftResult {
    if (hasPending(id)) {
      const status = flush()
      if (status !== 'stored') return status
    }
    // A recovered version may already have been changed in its originating window.
    if (!list(id).some(item => item.text === current.text && item.baseVersion === current.baseVersion)) {
      sessions.set(id, crypto.randomUUID())
      const status = set(id, current)
      if (status !== 'stored') return status
    }
    sessions.set(id, crypto.randomUUID())
    return 'stored'
  }
  return { get, set, remove, list, move, clearSaved, watch, windowId, setWorkspace, scheduleWrite, flush,
    hasPending, recovery, contains, preserveBeforeSwitch, owner, keyFor, removeIfSame,
    legacyRecords, matchLegacy, claimLegacy, discardLegacy }
}

export type DraftStore = ReturnType<typeof createDraftStore>
