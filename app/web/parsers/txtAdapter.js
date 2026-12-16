import { sanitizeUrl } from './markdownAdapter.js'
import { makeOutline, parsedDocument, readFence, reorderBlocks, sourceLines, stripClosingMarks, unsafeOrder } from './textOps.js'

const divider = /^[#=*_\- ]{3,}$/
const command = /^(?:\$\s+|(?:ssh|git|curl|kubectl|adb|scrcpy|docker|npm|pnpm|yarn|brew|python3?|scp|rsync|chmod|launchctl)(?:\s|$)|\/(?:Users|opt)\/)/
const field = /^([\p{L}_][\p{L}\p{N} _.\-()/（）]{0,47})\s*[:：]\s*(.*)$/u
const legacyField = /^(主账号|用户名|登录密码|SecretId|SecretKey|快捷登录|地址|账号|密码|端口|区域)\s+(.+)$/i

function heading(line) {
  const match = /^(#+)(.*)$/.exec(line.raw)
  if (!match || (match[1].length < 7 && !/^\s/.test(match[2]))) return null
  const title = stripClosingMarks(match[2].trimStart().replace(/^[-#=]+/, ''), '-#=')
  if (!title || divider.test(title)) return null
  return { title, level: match[1] === '##' ? 2 : 1, start: line.start, offset: line.end - line.start }
}

// Keep fragments, embedded # in passwords and quoted shell arguments intact.
function splitComment(raw) {
  let quote = ''
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]
    if (c === '\\' && quote !== "'") i++
    else if (quote) { if (c === quote) quote = '' }
    else if (c === '"' || c === "'") quote = c
    else if (c === '#' && i && /\s/.test(raw[i - 1])) {
      return { value: raw.slice(0, i).trim(), comment: raw.slice(i + 1).trim() }
    }
  }
  return { value: raw.trim(), comment: '' }
}

function httpUrl(value) {
  return /^https?:\/\//i.test(value) && !/\s/.test(value) ? sanitizeUrl(value) : null
}

function readCommand(text, lines, i) {
  let next = i + 1
  while (next < lines.length && /\\$/.test(lines[next - 1].raw)) next++
  const start = lines[i].start, end = lines[next - 1].end
  const raw = text.slice(start, end).replace(/(?:\r\n|[\r\n])$/, '')
  const { value, comment } = splitComment(raw)
  return { next, block: { type: 'command', raw, start, end, comment, copyText: value.replace(/^\$\s+/, '') } }
}

function classify(line) {
  const trimmed = line.raw.trim()
  const { value, comment } = splitComment(trimmed)
  const url = httpUrl(value)
  if (url) return { type: 'link', ...line, url, comment }
  const pair = !/^https?:/i.test(value) && (field.exec(value) || legacyField.exec(value))
  if (pair) {
    const item = { ...line, key: pair[1].trim(), value: pair[2], url: httpUrl(pair[2]), comment }
    return { type: 'kv-group', items: [item], start: line.start, end: line.end }
  }
  return { type: 'line-group', lines: [line], start: line.start, end: line.end }
}

function parse(text) {
  const lines = sourceLines(text)
  const headings = [], blocks = []
  let pendingDivider = null, adjacent = false
  for (let i = 0; i < lines.length;) {
    const line = lines[i]
    const trimmed = line.raw.trim()
    const title = heading(line)
    if (title) {
      headings.push(title)
      pendingDivider = null
      adjacent = false
      i++
      continue
    }
    if (!trimmed || divider.test(trimmed)) {
      if (trimmed && blocks.at(-1)?.sectionIndex === headings.length - 1)
        pendingDivider = { type: 'divider', ...line, sectionIndex: headings.length - 1 }
      adjacent = false
      i++
      continue
    }
    const group = readFence(lines, i) ?? (command.test(trimmed) ? readCommand(text, lines, i) : null)
    const block = group?.block ?? classify(line)
    i = group?.next ?? i + 1
    if (pendingDivider) blocks.push(pendingDivider)
    pendingDivider = null
    const last = blocks.at(-1)
    const fieldName = block.type === 'kv-group' ? 'items' : 'lines'
    if (adjacent && last.type === block.type && block[fieldName]) {
      last[fieldName].push(block[fieldName][0])
      last.end = block.end
    } else {
      blocks.push({ ...block, sectionIndex: headings.length - 1 })
    }
    adjacent = true
  }
  const start = lines[0]?.start ?? 0
  if (text.slice(start, headings[0]?.start ?? text.length).trim()) {
    headings.unshift({ title: '未分类', level: 1, implicit: true, start, offset: 0 })
    for (const block of blocks) block.sectionIndex++
  }
  return parsedDocument('structured-txt', text, lines, makeOutline(text, headings), blocks)
}

export function reorderSections(text, indices) {
  return reorderBlocks(text, parse(text).outline, indices, parse)
}

export function restoreOrder(text, keys) {
  if (!Array.isArray(keys) || new Set(keys).size !== keys.length) return unsafeOrder()
  const rank = new Map(keys.map((key, i) => [key, i]))
  const sections = parse(text).outline
  const order = sections.slice().sort((a, b) => (rank.get(a.key) ?? Infinity) - (rank.get(b.key) ?? Infinity))
  return reorderBlocks(text, sections, order.map(s => s.index), parse)
}

export const txtAdapter = { kind: 'structured-txt', parse, reorderSections, restoreOrder }
export default txtAdapter
