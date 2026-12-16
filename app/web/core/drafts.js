const prefix = 'kb.draft.v2.'

function failure(error) {
  return { ok: false, reason: error.name === 'QuotaExceededError' ? 'quota' : 'unavailable' }
}

export function createDraftStore(storage) {
  if (storage === undefined) {
    try { storage = globalThis.localStorage } catch { /* private browsing */ }
  }

  function remove(docId) {
    try {
      storage.removeItem(prefix + docId)
      return { ok: true }
    } catch (error) { return failure(error) }
  }

  function get(docId) {
    let raw
    try { raw = storage.getItem(prefix + docId) } catch { return null }
    if (raw == null) return null
    try {
      const draft = JSON.parse(raw)
      if (draft?.docId === docId && typeof draft.text === 'string' &&
          typeof draft.baseVersion === 'string') return draft
    } catch { /* Only evict an entry we successfully read. */ }
    remove(docId)
    return null
  }

  function set(docId, { baseVersion, text, updatedAt = Date.now(), label = '' }) {
    if (typeof text !== 'string' || typeof baseVersion !== 'string') return { ok: false, reason: 'invalid' }
    try {
      storage.setItem(prefix + docId, JSON.stringify({ docId, baseVersion, text, updatedAt, label }))
      return { ok: true }
    } catch (error) { return failure(error) }
  }

  function list() {
    const ids = []
    try {
      // Snapshot keys before get() can remove corrupt entries.
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i)
        if (key?.startsWith(prefix)) ids.push(key.slice(prefix.length))
      }
    } catch { return [] }
    return ids.map(get).filter(Boolean).sort((a, b) => b.updatedAt - a.updatedAt)
  }

  function move(oldDocId, newDocId) {
    if (oldDocId === newDocId) return { ok: true }
    const draft = get(oldDocId)
    if (!draft) return { ok: true }
    if (get(newDocId)) return { ok: false, reason: 'conflict' }
    // Never evict the only durable copy on a failed write.
    const result = set(newDocId, draft)
    return result.ok ? remove(oldDocId) : result
  }

  function removeMany(docIds) {
    let result = { ok: true }
    for (const id of docIds) {
      const removed = remove(id)
      if (!removed.ok) result = removed
    }
    return result
  }

  return { get, set, remove, move, removeMany, list, hasDraft: docId => get(docId) !== null }
}
