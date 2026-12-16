import { describe, expect, it } from 'vitest'
import { createDraftStore, draftPrefix } from '../store/drafts'

describe('draft persistence', () => {
  it('reads and migrates legacy v2 entries without losing their base version', () => {
    localStorage.setItem(draftPrefix + 'default:old.md', JSON.stringify({
      docId: 'default:old.md', baseVersion: 'sha-a', text: 'draft', label: 'Old', updatedAt: 55,
    }))
    const drafts = createDraftStore()
    expect(drafts.move('default:old.md', 'default:new.md')).toBe('stored')
    expect(localStorage.getItem(draftPrefix + 'default:old.md')).toBeNull()
    expect(drafts.get('default:new.md')).toMatchObject({
      docId: 'default:new.md', baseVersion: 'sha-a', text: 'draft', label: 'Old', updatedAt: 55,
    })
  })

  it('handles QuotaExceededError with a memory overlay and supports removal', () => {
    const storage: Storage = {
      get length() { return localStorage.length },
      key: index => localStorage.key(index),
      getItem: key => localStorage.getItem(key),
      clear: () => localStorage.clear(),
      removeItem: key => localStorage.removeItem(key),
      setItem() { throw new DOMException('quota', 'QuotaExceededError') },
    }
    const drafts = createDraftStore(storage)
    expect(drafts.set('default:a.md', { text: 'safe', baseVersion: 'v1' })).toBe('quota')
    expect(drafts.list()).toMatchObject([{ docId: 'default:a.md', text: 'safe' }])
    expect(drafts.remove('default:a.md')).toBe('stored')
    expect(drafts.get('default:a.md')).toBeNull()
  })

  it('handles unavailable storage and ignores malformed entries', () => {
    const memory = createDraftStore(null)
    expect(memory.set('default:a.md', { text: 'unsaved', baseVersion: 'base' })).toBe('unavailable')
    expect(memory.move('default:a.md', 'default:b.md')).toBe('unavailable')
    expect(memory.get('default:a.md')).toBeNull()
    expect(memory.get('default:b.md')?.text).toBe('unsaved')
    localStorage.setItem(draftPrefix + 'bad', '{"text":42}')
    expect(createDraftStore().list()).toEqual([])
  })
})

it('refuses a durable move collision even after a cached removal', () => {
  const drafts = createDraftStore()
  drafts.set('old', { text: 'mine', baseVersion: 'a' })
  drafts.remove('new')
  createDraftStore().set('new', { text: 'theirs', baseVersion: 'b' })
  expect(drafts.move('old', 'new')).toEqual({ ok: false, reason: 'conflict' })
  const check = createDraftStore()
  expect(check.get('old')?.text).toBe('mine')
  expect(check.get('new')?.text).toBe('theirs')
})

it('keeps later revisions and cleans exact saved text from legacy drafts', () => {
  const drafts = createDraftStore()
  drafts.set('id', { text: 'sent', baseVersion: 'v1' })
  const submitted = drafts.get('id')
  drafts.set('id', { text: 'later', baseVersion: 'v1' })
  drafts.clearSaved('id', 'sent', submitted)
  expect(drafts.get('id')?.text).toBe('later')
  localStorage.setItem(draftPrefix + 'id', JSON.stringify({ docId: 'id', text: 'legacy', baseVersion: 'v1' }))
  drafts.clearSaved('id', 'legacy')
  expect(localStorage.getItem(draftPrefix + 'id')).toBeNull()
})
