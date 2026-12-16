// All ranges are half-open UTF-16 offsets into the unmodified source.
// A line's end includes its terminator, while raw excludes it.
export function sourceLines(text) {
  const lines = []
  let start = text.startsWith('\uFEFF') ? 1 : 0
  for (const match of text.matchAll(/\r\n?|\n/g)) {
    const end = match.index + match[0].length
    lines.push({ start, end, raw: text.slice(start, match.index) })
    start = end
  }
  if (start < text.length) lines.push({ start, end: text.length, raw: text.slice(start) })
  return lines
}

// Only a whitespace-separated suffix is decoration. Preserve C#, F# and C++.
export function stripClosingMarks(value, marks) {
  const title = value.trim()
  let i = title.length
  while (i && marks.includes(title[i - 1])) i--
  return !i || /\s/.test(title[i - 1]) ? title.slice(0, i).trimEnd() : title
}

export function makeOutline(text, headings) {
  const counts = new Map()
  return headings.map(({ start, offset, title, ...rest }, index) => {
    const end = headings[index + 1]?.start ?? text.length
    const raw = text.slice(start, end)
    const count = (counts.get(title) ?? 0) + 1
    counts.set(title, count)
    return { id: 'section-' + index, title, key: title + '|' + count, index,
      start, end, offset, raw, content: raw.slice(offset), ...rest }
  })
}

export function parsedDocument(kind, text, lines, outline, blocks, frontmatter = null) {
  const words = text.match(/\p{Script=Han}|[\p{L}\p{N}_]+/gu)?.length ?? 0
  const editable = kind !== 'code'
  return {
    kind, frontmatter, outline, blocks,
    stats: { lines: lines.length, chars: text.length, words, sections: outline.length,
      readingMinutes: Math.ceil(words / 250) },
    capabilities: { supportsSections: editable, supportsReorder: editable },
  }
}

export function readFence(lines, i) {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i].raw)
  if (!match || (match[1][0] === '`' && match[2].includes('`'))) return null
  const marker = match[1]
  const code = []
  let next = i + 1
  while (next < lines.length) {
    const raw = lines[next++].raw
    const close = /^ {0,3}([`~]+)[ \t]*$/.exec(raw)
    if (close && close[1].startsWith(marker) && !close[1].includes(marker[0] === '~' ? '`' : '~')) break
    code.push(raw)
  }
  return { next, block: { type: 'code', lang: match[2].trim().split(/\s/, 1)[0],
    code: code.join('\n'), start: lines[i].start, end: lines[next - 1].end } }
}

const eolOf = text => text.match(/\r\n?|\n/)?.[0] ?? '\n'
const endsLine = text => /[\r\n]$/.test(text)

export function replaceRange(text, start, end, replacement) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > text.length)
    throw new RangeError('文本范围无效')
  return text.slice(0, start) + replacement + text.slice(end)
}

export function deleteRange(text, start, end) {
  return replaceRange(text, start, end, '')
}

export function insertSection(text, title, body = '', style = '#') {
  if (!title.trim() || /[\r\n]/.test(title)) throw new TypeError('章节标题必须为单行')
  const marker = /^#+$/.test(style) ? style : '#'
  const eol = eolOf(text)
  const gap = !text || /[\r\n]{2}$/.test(text.slice(-4).replaceAll('\r\n', '\n'))
    ? '' : endsLine(text) ? eol : eol + eol
  return text + gap + marker + ' ' + title.trim() + eol + body
}

export function appendToSection(text, section, body) {
  const { start, end, raw } = section
  if (text.slice(start, end) !== raw) throw new RangeError('章节已改变')
  if (!body) return text
  const eol = eolOf(text)
  const prefix = raw && !endsLine(raw) ? eol : ''
  const suffix = end < text.length && !endsLine(body) ? eol : ''
  return replaceRange(text, end, end, prefix + body + suffix)
}

export const unsafeOrder = () => ({ ok: false, error: '章节顺序或内容校验失败，已取消重排' })

// The parser must reproduce every expected slice, including its exact heading and body.
// When EOF has no newline, swap the entire terminal newline run. Moving just
// one LF from a blank-line gap would make the inverse permutation ambiguous.
export function reorderBlocks(text, blocks, newOrderIndices, parseFn) {
  try {
    if (!Array.isArray(newOrderIndices) || newOrderIndices.length !== blocks.length ||
        new Set(newOrderIndices).size !== blocks.length ||
        !newOrderIndices.every(i => Number.isInteger(i) && i >= 0 && i < blocks.length)) return unsafeOrder()
    const read = source => {
      const result = parseFn(source)
      return Array.isArray(result) ? result : result.outline
    }
    const matches = (source, expected, prefix) => {
      const actual = read(source)
      let pos = prefix.length
      return actual.length === expected.length && expected.every((block, index) => {
        const item = actual[index]
        if (item.start !== pos || item.title !== block.title || item.level !== block.level ||
            item.raw !== block.raw || source.slice(item.start, item.end) !== block.raw) return false
        pos += block.raw.length
        return pos === item.end
      }) && pos === source.length
    }
    const prefix = text.slice(0, blocks[0]?.start ?? text.length)
    if (!matches(text, blocks, prefix)) return unsafeOrder()
    const ordered = newOrderIndices.map(i => ({ ...blocks[i] }))
    const oldLast = ordered[newOrderIndices.indexOf(blocks.length - 1)]
    const last = ordered.at(-1)
    if (oldLast !== last && !endsLine(oldLast.raw)) {
      let i = last.raw.length
      while (i && /[\r\n]/.test(last.raw[i - 1])) i--
      if (i === last.raw.length) return unsafeOrder()
      oldLast.raw += last.raw.slice(i)
      last.raw = last.raw.slice(0, i)
    }
    for (const [i, block] of ordered.entries()) {
      if (i && block.implicit) block.raw = '# 未分类' + eolOf(text) + block.raw
    }
    const result = prefix + ordered.map(s => s.raw).join('')
    return matches(result, ordered, prefix) ? { ok: true, text: result } : unsafeOrder()
  } catch {
    return unsafeOrder()
  }
}
