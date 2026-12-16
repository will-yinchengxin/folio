import { makeOutline, parsedDocument, readFence, reorderBlocks, sourceLines, stripClosingMarks, unsafeOrder } from './textOps.js'

// Return the original safe destination. Never repair a suspicious scheme into a link.
export function sanitizeUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null
  const url = rawUrl.trim()
  if (!url || /[\s\\\p{Cc}\p{Cf}<>]/u.test(url) || url.startsWith('//')) return null
  if (url.startsWith('#')) return url
  if (!/^[^/?#]*:/.test(url)) return url
  if (!/^(?:https?:\/\/|mailto:).+/i.test(url)) return null
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'mailto:' || parsed.hostname ? url : null
  } catch { return null }
}

const punctuation = /[\p{P}\p{S}]/u
const escapes = /\\([!-/:-@[-`{-~])/g
const plain = text => ({ type: 'text', text })

// Pre-index matching delimiters so unmatched openers never rescan the whole suffix.
function delimiters(str) {
  const stack = { '[': [], '(': [] }
  const pairs = new Map(), ticks = new Map()
  for (const match of str.matchAll(/\\[!-/:-@[-`{-~]|`+|[\[\]()]/g)) {
    const c = match[0], i = match.index
    if (c === '[' || c === '(') stack[c].push(i)
    else if (c === ']' || c === ')') {
      const open = stack[c === ']' ? '[' : '('].pop()
      if (open !== undefined) pairs.set(open, i)
    } else if (c[0] === '`') {
      const open = ticks.get(c.length)
      if (open !== undefined) pairs.set(open, i)
      ticks.set(c.length, i)
    }
  }
  return pairs
}

function destination(value) {
  const match = /^(?:<([^<>]*)>|(\S+?))(?:\s+(?:"([^"]*)"|'([^']*)'|\(([^()]*)\)))?$/.exec(value.trim())
  if (!match) return null
  const url = sanitizeUrl((match[1] ?? match[2]).replace(escapes, '$1'))
  return url && { url, title: match[3] ?? match[4] ?? match[5] ?? '' }
}

function bareUrl(str, start, markers) {
  const found = /^https?:\/\/[^\s<>"'`]+/i.exec(str.slice(start))
  if (!found) return null
  let depth = 0, length = 0
  for (const c of found[0]) {
    if (c === '(') depth++
    if (c === ')' && --depth < 0) break
    length += c.length
  }
  while (length && '.,:;!?。，；！？”'.includes(found[0][length - 1])) length--
  for (let i = markers.length - 1; i >= 0; i--) {
    const { char, size } = markers[i]
    if (!found[0].endsWith(char.repeat(size), length)) break
    length -= size
  }
  return sanitizeUrl(found[0].slice(0, length))
}

const referenceKey = label => label.trim().replace(/\s+/g, ' ').toLowerCase()

export function parseInlines(str, references, links = true) {
  if (!/[`*_~[\\<]|https?:/i.test(str)) return str ? [plain(str)] : []
  const pairs = delimiters(str)
  const nodes = [], markers = []
  let from = 0, i = 0
  function flush() {
    if (i > from) nodes.push(plain(str.slice(from, i)))
    from = i
  }
  function emit(node, end) {
    flush()
    nodes.push(node)
    i = from = end
  }

  while (i < str.length) {
    const c = str[i]
    if (c === '\\' && /[!-/:-@[-`{-~]/.test(str[i + 1] ?? '')) {
      emit(plain(str[i + 1]), i + 2)
      continue
    }
    if (c === '`') {
      let end = i + 1
      while (str[end] === c) end++
      const close = pairs.get(i)
      if (close === undefined) { i = end; continue }
      let code = str.slice(end, close).replace(/\r\n?|\n/g, ' ')
      if (code.startsWith(' ') && code.endsWith(' ') && code.trim()) code = code.slice(1, -1)
      emit({ type: 'code', code }, close + end - i)
      continue
    }
    const image = c === '!' && str[i + 1] === '['
    if (image || (links && c === '[')) {
      const open = i + Number(image), close = pairs.get(open)
      if (close !== undefined) {
        let end = close, target
        if (str[close + 1] === '(' && pairs.has(close + 1)) {
          end = pairs.get(close + 1)
          target = destination(str.slice(close + 2, end))
        } else if (references?.size && close - open <= 1000) {
          let key = str.slice(open + 1, close)
          if (str[close + 1] === '[' && pairs.has(close + 1)) {
            end = pairs.get(close + 1)
            if (end - close <= 1001) key = str.slice(close + 2, end) || key
            else key = ''
          }
          target = references.get(referenceKey(key))
        }
        if (target === undefined) { i++; continue }
        const label = str.slice(open + 1, close)
        if (!target) emit(plain(str.slice(i, end + 1)), end + 1)
        else if (image) emit({ type: 'image', alt: label, ...target }, end + 1)
        else emit({ type: 'link', ...target, inlines: parseInlines(label, references, false) }, end + 1)
        continue
      }
    }
    if (links && c === '<') {
      const match = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(str.slice(i))
      const url = match && sanitizeUrl(match[1])
      if (url) {
        emit({ type: 'link', url, inlines: [plain(url)] }, i + match[0].length)
        continue
      }
    }
    if (links && (c === 'h' || c === 'H') && !/\w/.test(str[i - 1] ?? '')) {
      const url = bareUrl(str, i, markers)
      if (url) {
        emit({ type: 'link', url, inlines: [plain(url)] }, i + url.length)
        continue
      }
    }
    if (c !== '*' && c !== '_' && c !== '~') { i++; continue }
    let end = i + 1
    while (str[end] === c) end++
    const before = str[i - 1] ?? ' ', after = str[end] ?? ' '
    const left = !/\s/.test(after) && (!punctuation.test(after) || /[\s\p{P}\p{S}]/u.test(before))
    const right = !/\s/.test(before) && (!punctuation.test(before) || /[\s\p{P}\p{S}]/u.test(after))
    const canOpen = left && (c !== '_' || !right || punctuation.test(before))
    const canClose = right && (c !== '_' || !left || punctuation.test(after))
    flush()
    while (i < end) {
      const top = markers.at(-1)
      if (canClose && top?.char === c && top.size <= end - i) {
        markers.pop()
        const inlines = nodes.splice(top.index + 1)
        nodes[top.index] = { type: c === '~' ? 'del' : top.size === 2 ? 'strong' : 'em', inlines }
        i += top.size
      } else if (canOpen && markers.length < 48 && (c !== '~' || end - i >= 2)) {
        const size = c !== '~' && (end - i) % 2 ? 1 : 2
        markers.push({ char: c, size, index: nodes.length })
        nodes.push(plain(c.repeat(size)))
        i += size
      } else {
        nodes.push(plain(str.slice(i, end)))
        i = end
      }
    }
    from = i
  }
  flush()
  return nodes
}

const atx = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/
const setext = /^ {0,3}(=+|-+)[ \t]*$/
const quote = /^ {0,3}>[ \t]?/
const listMarker = /^( {0,3})([-+*]|\d{1,9}[.)])([ \t]+|$)(.*)$/
const rule = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/
const beginsBlock = raw => atx.test(raw) || rule.test(raw) || quote.test(raw) ||
  listMarker.test(raw) || /^ {0,3}(?:`{3,}|~{3,})/.test(raw) || /^ {4}/.test(raw)

function metadata(lines) {
  if (lines[0]?.raw.trimEnd() !== '---') return null
  const entries = []
  for (let i = 1; i < lines.length; i++) {
    const raw = lines[i].raw.trimEnd()
    if (raw === '---') return { entries, next: i + 1 }
    if (!raw.trim() || /^\s*#/.test(raw)) continue
    const pair = /^([^:]+):\s*(.*)$/.exec(raw)
    if (!pair) return null
    entries.push({ key: pair[1].trim(), value: pair[2] })
  }
  return null
}

function cells(raw) {
  const row = raw.trim().replace(/^\|/, '')
  const parts = row.split(/(?<!\\)\|/)
  if (parts.at(-1) === '') parts.pop()
  return parts.map(cell => cell.trim().replace(/\\\|/g, '|'))
}

function readTable(lines, i, inline) {
  if (!lines[i].raw.includes('|') || !lines[i + 1]) return null
  const headers = cells(lines[i].raw), separators = cells(lines[i + 1].raw)
  if (!headers.length || separators.length !== headers.length ||
      !separators.every(s => /^:?-+:?$/.test(s))) return null
  const alignments = separators.map(s => s.startsWith(':') ?
    (s.endsWith(':') ? 'center' : 'left') : s.endsWith(':') ? 'right' : null)
  const rows = []
  let next = i + 2
  while (next < lines.length && lines[next].raw.trim() && !beginsBlock(lines[next].raw)) {
    const values = cells(lines[next++].raw)
    rows.push(headers.map((_, j) => inline(values[j] ?? '')))
  }
  return { next, block: { type: 'table', headers: headers.map(inline), alignments, rows } }
}

function strip(line, count) {
  return { raw: line.raw.slice(count), start: line.start + count, end: line.end }
}

function readQuote(lines, i, depth, inline) {
  const inner = []
  let next = i
  while (next < lines.length) {
    const match = quote.exec(lines[next].raw)
    if (!match) break
    inner.push(strip(lines[next++], match[0].length))
  }
  const alert = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s+(.*))?$/i.exec(inner[0].raw.trim())
  const block = alert ? { type: 'callout', variant: alert[1].toLowerCase(), title: alert[2] || alert[1] }
    : { type: 'blockquote' }
  if (alert) inner.shift()
  block.blocks = parseBlocks(inner, 0, depth + 1, inline)
  return { next, block }
}

function readList(lines, i, first, depth, inline) {
  const marker = first[2].at(-1), ordered = /\d/.test(first[2])
  const items = []
  let next = i
  while (next < lines.length) {
    const raw = lines[next].raw
    const match = listMarker.exec(raw)
    if (!match || match[2].at(-1) !== marker || rule.test(raw)) break
    const indent = raw.length - match[4].length
    const inner = [strip(lines[next++], indent)]
    const task = /^\[([ xX])\](?:\s+|$)/.exec(inner[0].raw)
    if (task) inner[0] = strip(inner[0], task[0].length)
    while (next < lines.length) {
      const line = lines[next]
      if (!line.raw.trim()) inner.push(line)
      else if (line.raw.startsWith(' '.repeat(indent))) inner.push(strip(line, indent))
      else if (inner.at(-1).raw.trim() && !beginsBlock(line.raw)) inner.push(line)
      else break
      next++
    }
    const children = parseBlocks(inner, 0, depth + 1, inline)
    const inlines = children[0]?.type === 'paragraph' ? children.shift().inlines : []
    items.push({ checked: task ? task[1] !== ' ' : null, inlines, children })
  }
  // "start" is the first ordered number. sourceStart is the range offset for lists.
  return { next, block: { type: 'list', ordered, start: ordered ? parseInt(first[2], 10) : 1, items } }
}

function parseBlocks(lines, i, depth, inline, headings) {
  const blocks = []
  if (depth >= 24) return [{ type: 'paragraph', inlines: [plain(lines.map(l => l.raw).join('\n'))] }]
  function add(block, next) {
    const start = lines[i].start, end = lines[next - 1].end
    if (block.type === 'heading') {
      const index = headings?.length ?? blocks.length
      block.id = (headings ? 'section-' : 'nested-' + start + '-') + index
      block.inlines = inline(block.title)
      headings?.push({ title: block.title, level: block.level, start, offset: end - start })
    }
    if (headings) block.sectionIndex = headings.length - 1
    blocks.push({ start, end, ...block, sourceStart: start })
    i = next
  }

  while (i < lines.length) {
    const raw = lines[i].raw
    if (!raw.trim()) { i++; continue }
    const hash = atx.exec(raw)
    if (hash) {
      const title = stripClosingMarks(hash[2] ?? '', '#')
      add({ type: 'heading', level: hash[1].length, title }, i + 1)
      continue
    }
    if (rule.test(raw)) { add({ type: 'hr' }, i + 1); continue }
    if (/^(?: {4}|\t)/.test(raw)) {
      let end = i + 1
      while (end < lines.length && (/^(?: {4}|\t)/.test(lines[end].raw) || !lines[end].raw.trim())) end++
      while (!lines[end - 1].raw.trim()) end--
      const code = lines.slice(i, end).map(l => l.raw.replace(/^(?: {4}|\t)/, '')).join('\n')
      add({ type: 'code', lang: '', code }, end)
      continue
    }
    const marker = listMarker.exec(raw)
    const group = readFence(lines, i) ?? (quote.test(raw) ? readQuote(lines, i, depth, inline) :
      marker ? readList(lines, i, marker, depth, inline) : readTable(lines, i, inline))
    if (group) { add(group.block, group.next); continue }

    let next = i + 1
    while (next < lines.length && lines[next].raw.trim() && !setext.test(lines[next].raw) &&
           !beginsBlock(lines[next].raw)) next++
    const content = lines.slice(i, next).map(l => l.raw.trim()).join('\n')
    const underline = next < lines.length && setext.exec(lines[next].raw)
    if (underline) {
      add({ type: 'heading', level: underline[1][0] === '=' ? 1 : 2, title: content }, next + 1)
    } else add({ type: 'paragraph', inlines: inline(content) }, next)
  }
  return blocks
}

function parse(text) {
  const lines = sourceLines(text)
  const front = metadata(lines), headings = []
  const start = front?.next ?? 0
  const references = new Map()
  // Definitions can follow their uses. Blank only the analysis line, preserving
  // every source range and leaving fenced examples untouched.
  if (text.includes(']:')) {
    for (let i = start; i < lines.length; i++) {
      const fence = readFence(lines, i)
      if (fence) { i = fence.next - 1; continue }
      const match = /^ {0,3}\[([^\[\]]{1,999})\]:[ \t]*(\S.*)$/.exec(lines[i].raw)
      if (!match) continue
      const key = referenceKey(match[1])
      const target = destination(match[2])
      if (!key || !target) continue
      if (!references.has(key)) references.set(key, target)
      lines[i].raw = ''
    }
  }
  const blocks = parseBlocks(lines, start, 0, str => parseInlines(str, references), headings)
  return parsedDocument('markdown', text, lines, makeOutline(text, headings), blocks, front?.entries)
}

function parents(order, sections) {
  const parent = new Map(), stack = []
  for (const index of order) {
    while (stack.length && sections[stack.at(-1)].level >= sections[index].level) stack.pop()
    parent.set(index, stack.at(-1))
    stack.push(index)
  }
  return parent
}

// Accept either the full flattened order or a permutation of sibling roots.
// In the latter form each root implicitly carries all its descendants.
export function reorderSections(text, indices) {
  const sections = parse(text).outline
  if (!Array.isArray(indices) || new Set(indices).size !== indices.length ||
      indices.some(i => !Number.isInteger(i) || !sections[i])) return unsafeOrder()
  const original = sections.map(s => s.index)
  const before = parents(original, sections)
  let order = indices
  if (indices.length !== sections.length) {
    if (!indices.length) return unsafeOrder()
    const first = indices[0], selected = new Set(indices)
    if (indices.some(i => before.get(i) !== before.get(first) ||
        (before.get(i) !== undefined && sections[i].level !== sections[first].level)))
      return unsafeOrder()
    const trees = new Map()
    for (const index of indices) {
      let end = index + 1
      while (end < sections.length && sections[end].level > sections[index].level) end++
      trees.set(index, original.slice(index, end))
    }
    order = []
    let cursor = 0
    for (let i = 0; i < sections.length;) {
      if (!selected.has(i)) { order.push(i++); continue }
      for (const child of trees.get(indices[cursor++])) order.push(child)
      i += trees.get(i).length
    }
  }
  const after = parents(order, sections)
  if (original.some(i => before.get(i) !== after.get(i))) return unsafeOrder()
  return reorderBlocks(text, sections, order, parse)
}

export const markdownAdapter = { kind: 'markdown', parse, reorderSections }
export default markdownAdapter
