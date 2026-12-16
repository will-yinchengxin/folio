export const draftPrefix = 'kb.draft.v2.'

export interface Draft {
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

export function createDraftStore(storage?: Storage | null) {
  if (storage === undefined) {
    try { storage = globalThis.localStorage } catch { storage = null }
  }
  const windowId = crypto.randomUUID()
  let rev = 0
  // Only failed writes need an overlay. A successful write must not cache
  // a stale draft or tombstone over another window's newer value.
  const memory = new Map<string, Draft | null>()
  function parse(docId: string, raw: string | null): Draft | null {
    if (!raw) return null
    try {
      const item = JSON.parse(raw) as Partial<Draft> | null
      if (item?.docId !== docId || typeof item.text !== 'string' || typeof item.baseVersion !== 'string') return null
      return { docId, text: item.text, baseVersion: item.baseVersion, updatedAt: item.updatedAt ?? 0, label: item.label ?? '',
        ownerId: item.ownerId, rev: item.rev }
    } catch { return null }
  }
  function get(docId: string): Draft | null {
    if (memory.has(docId)) return memory.get(docId) ?? null
    try { return parse(docId, storage?.getItem(draftPrefix + docId) ?? null) }
    catch { return null }
  }
  function set(docId: string, content: DraftContent): DraftResult {
    const draft = { ...content, docId, ownerId: windowId, rev: ++rev, updatedAt: content.updatedAt ?? Date.now(), label: content.label ?? '' }
    memory.set(docId, draft)
    try {
      if (!storage) return 'unavailable'
      storage.setItem(draftPrefix + docId, JSON.stringify(draft))
      memory.delete(docId)
      return 'stored'
    } catch (error) {
      return typeof error === 'object' && error !== null && 'name' in error && error.name === 'QuotaExceededError'
        ? 'quota' : 'unavailable'
    }
  }
  function remove(docId: string): DraftResult {
    memory.set(docId, null)
    try {
      if (!storage) return 'unavailable'
      storage.removeItem(draftPrefix + docId)
      memory.delete(docId)
      return 'stored'
    } catch { return 'unavailable' }
  }
  function clearSaved(docId: string, text: string, submitted?: Draft | null): DraftResult {
    const matches = (draft: Draft) => draft.text === text ||
      (draft.ownerId === windowId && submitted?.ownerId === windowId && draft.rev === submitted.rev)
    const overlay = memory.get(docId)
    if (overlay && !matches(overlay)) return 'stored'
    memory.delete(docId)
    try {
      if (!storage) return 'unavailable'
      // Read the durable value immediately before cleanup, even after quota errors.
      const current = parse(docId, storage.getItem(draftPrefix + docId))
      if (current && matches(current)) storage.removeItem(draftPrefix + docId)
      return 'stored'
    } catch { return 'unavailable' }
  }
  function watch(onChange: (id: string, draft: Draft | null) => void) {
    const listener = (event: StorageEvent) => {
      if (!event.key?.startsWith(draftPrefix) || (event.storageArea && event.storageArea !== storage)) return
      const id = event.key.slice(draftPrefix.length)
      const draft = parse(id, event.newValue)
      if (draft?.ownerId !== windowId) onChange(id, draft)
    }
    window.addEventListener('storage', listener)
    return () => window.removeEventListener('storage', listener)
  }
  function list() {
    const ids = new Set(memory.keys())
    try {
      for (let i = 0; storage && i < storage.length; i++) {
        const key = storage.key(i)
        if (key?.startsWith(draftPrefix)) ids.add(key.slice(draftPrefix.length))
      }
    } catch { /* In-memory entries remain available. */ }
    return [...ids].map(get).filter(draft => draft !== null).sort((a, b) => b.updatedAt - a.updatedAt)
  }
  function move(oldId: string, newId: string): DraftResult | { ok: false; reason: 'conflict' } {
    if (oldId === newId) return 'stored'
    try {
      if (get(newId) || storage?.getItem(draftPrefix + newId) != null) return { ok: false, reason: 'conflict' }
    } catch { return 'unavailable' }
    const previous = get(oldId)
    if (!previous) return 'stored'
    const result = set(newId, previous)
    if (result === 'stored') return clearSaved(oldId, previous.text, previous)
    // Keep the last durable copy if the destination write failed.
    memory.set(oldId, null)
    return result
  }
  return { get, set, remove, list, move, clearSaved, watch, windowId }
}

export type DraftStore = ReturnType<typeof createDraftStore>
