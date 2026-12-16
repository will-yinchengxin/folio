import type { DocKind, Fields } from '../../types/api'
import { parseOutline, type Section } from './outlineParser'

export function siblings(sections: Section[], kind: DocKind, from: number) {
  const item = sections[from]
  if (!item || kind === 'code') return []
  return sections.flatMap((s, i) => kind === 'structured-txt' ||
    (s.parent === item.parent && s.level === item.level) ? [i] : [])
}

export function keys(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(k => typeof k === 'string') : []
}

function permute(text: string, kind: DocKind, before: Section[], order: number[], prefs: Fields) {
  if (kind === 'code' || !before.length || new Set(order).size !== before.length) return null
  const original = keys(prefs.originalOrder)
  const slices = order.map(i => text.slice(before[i].start, before[i + 1]?.start))
  // Keep the EOF separator at EOF, including a single final newline. Undo the
  // previous swap first so multiple moves with unequal gaps are reversible.
  const last = order.indexOf(before.length - 1)
  const origin = order.findIndex(i => before[i].key === original.at(-1))
  const home = origin < 0 ? last : origin
  function gapStart(slice: string) {
    // Spaces on the last content line may be a Markdown hard break.
    let start = slice.length
    for (let i = start - 1; i >= 0; i--) {
      if (slice[i] === '\n' || slice[i] === '\r') start = i
      else if (slice[i] !== ' ' && slice[i] !== '\t') break
    }
    return start
  }
  function swapGaps(a: number, b: number) {
    if (a === b) return
    const left = slices[a], right = slices[b]
    const x = gapStart(left), y = gapStart(right)
    slices[a] = left.slice(0, x) + right.slice(y)
    slices[b] = right.slice(0, y) + left.slice(x)
  }
  swapGaps(home, last)
  swapGaps(home, order.length - 1)
  const next = text.slice(0, before[0].start) + slices.join('')
  const after = parseOutline(next, kind)
  if (after.length !== before.length) return null
  const mapping = new Map<string, string>()
  for (const [i, s] of after.entries()) {
    const old = before[order[i]]
    if (s.level !== old.level || s.text !== old.text || (s.parent === null ? null : order[s.parent]) !== old.parent ||
        next.slice(s.start, after[i + 1]?.start) !== slices[i]) return null
    mapping.set(old.key, s.key)
  }
  const project = (items: string[]) => items.flatMap(key => mapping.get(key) ?? [])
  return { text: next, sections: after, order, prefs: {
    originalOrder: project(original.length ? original : before.map(s => s.key)),
    stars: project(keys(prefs.stars)), recentSections: project(keys(prefs.recentSections)),
  } }
}

export function moveSection(text: string, kind: DocKind, from: number, to: number, prefs: Fields = {}) {
  const list = parseOutline(text, kind)
  if (from === to || !siblings(list, kind, from).includes(to)) return null
  const order = list.map((_, i) => i)
  const stop = (i: number) => {
    let j = i + 1
    while (j < list.length && list[j].start < list[i].end) j++
    return j
  }
  const moving = order.splice(from, stop(from) - from)
  order.splice(from < to ? stop(to) - moving.length : to, 0, ...moving)
  return permute(text, kind, list, order, prefs)
}

export function restoreOrder(text: string, kind: DocKind, prefs: Fields) {
  const list = parseOutline(text, kind)
  const rank = new Map(keys(prefs.originalOrder).map((key, i) => [key, i]))
  if (!rank.size) return null
  const children = new Map<number | null, number[]>()
  list.forEach((s, i) => {
    if (!children.has(s.parent)) children.set(s.parent, [])
    children.get(s.parent)!.push(i)
  })
  const order: number[] = []
  function visit(parent: number | null) {
    const group = children.get(parent) ?? []
    group.sort((a, b) => (rank.get(list[a].key) ?? Infinity) - (rank.get(list[b].key) ?? Infinity))
    for (const i of group) { order.push(i); visit(i) }
  }
  visit(null)
  const result = permute(text, kind, list, order, prefs)
  if (result) result.prefs.originalOrder = []
  return result
}
