import type { DocKind } from '../../types/api'

const newline = /\r\n?|\n/
const ending = /(?:\r\n?|\n)$/
const trailingGap = /(?:[\r\n][ \t]*)+$/
const normalize = (value: string, eol: string) => value.replace(/\r\n?|\n/g, eol)

// The final line separator belongs to the selected range. A BOM never does.
function range(text: string, start: number, end: number) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) return
  let line = 1
  let from = Number(text.startsWith('\uFEFF'))
  let to = text.length
  for (const match of text.matchAll(/\r\n?|\n/g)) {
    const next = match.index + match[0].length
    if (line < start) from = next
    if (line === end) { to = next; break }
    line++
    if (next === text.length) return
  }
  if (line < end || from >= to) return
  const raw = text.slice(from, to)
  return { before: text.slice(0, from), raw, after: text.slice(to), eol: newline.exec(raw)?.[0] ?? newline.exec(text)?.[0] ?? '\n' }
}

export function sectionText(text: string, start: number, end: number) {
  return range(text, start, end)?.raw ?? ''
}

export function replaceSectionRange(text: string, start: number, end: number, next: string) {
  const r = range(text, start, end)
  if (!r || next === r.raw) return text
  const separator = ending.test(next) ? '' : ending.exec(r.raw)?.[0] ?? ''
  return r.before + normalize(next, r.eol) + separator + r.after
}

export function appendToSectionRange(text: string, start: number, end: number, block: string) {
  const r = range(text, start, end)
  if (!r || !block.trim()) return text
  const body = r.raw.replace(trailingGap, '')
  return r.before + body + (body ? r.eol : '') + normalize(block.replace(trailingGap, ''), r.eol) +
    r.raw.slice(body.length) + r.after
}

export function deleteSectionRange(text: string, start: number, end: number) {
  const r = range(text, start, end)
  if (!r) return text
  const left = r.before.replace(trailingGap, '')
  if (!r.after) return left + (left.replace(/^\uFEFF/, '') ? ending.exec(text)?.[0] ?? '' : '')
  const right = r.after.replace(/^(?:[ \t]*(?:\r\n?|\n))+/, '')
  const gap = (r.before.slice(left.length) + r.after.slice(0, r.after.length - right.length)).match(/\r\n?|\n/g)
  return left + (left.replace(/^\uFEFF/, '') ? gap?.slice(0, 2).join('') ?? '' : '') + right
}

export function replaceSingleLine(text: string, line: number, next: string) {
  return newline.test(next) ? text : replaceSectionRange(text, line, line, next)
}

export function deleteSingleLine(text: string, line: number) {
  const r = range(text, line, line)
  if (!r) return text
  return !r.after && !ending.test(text) ? r.before.replace(ending, '') : r.before + r.after
}

export function appendNewSection(text: string, kind: DocKind, title: string, body: string) {
  if (kind === 'code' || !title.trim() || newline.test(title)) return text
  const eol = newline.exec(text)?.[0] ?? '\n'
  const header = (kind === 'markdown' ? '## ' : '# ') + title.trim()
  const gap = text.match(trailingGap)?.[0].match(/\r\n?|\n/g)?.length ?? 0
  const separator = text.replace(/^\uFEFF/, '') ? eol.repeat(Math.max(0, 2 - gap)) : ''
  const section = header + (body ? eol + normalize(body, eol) : '')
  return text + separator + section + (ending.test(text) && !ending.test(section) ? eol : '')
}
