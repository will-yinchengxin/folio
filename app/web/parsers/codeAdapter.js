import { makeOutline, parsedDocument, sourceLines } from './textOps.js'

// Scan tokens instead of JSON.parse(text) so duplicate keys and their offsets survive.
function jsonHeadings(text) {
  const result = []
  let depth = 0
  for (const token of text.matchAll(/"(?:\\[\s\S]|[^"\\])*"\s*:?|[{}[\]]/g)) {
    const value = token[0]
    if (value === '{' || value === '[') depth++
    else if (value === '}' || value === ']') depth--
    else if (depth === 1 && value.endsWith(':')) {
      try {
        const title = JSON.parse(value.slice(0, -1))
        result.push({ title, level: 1, start: token.index, offset: value.length })
      } catch { /* Invalid keys remain visible in the source. */ }
    }
  }
  return result
}

const patterns = {
  yaml: /^(?![#\s-])("[^"]+"|'[^']+'|[^:#\r\n]+):(?:\s|$)/,
  ini: /^\s*\[\[?([^\]]+)\]\]?/,
  sh: /^\s*(?:function\s+([\w.-]+)|([\w.-]+)\s*\(\s*\))\s*(?:\(\s*\)\s*)?(?:\{|$)/,
}
const aliases = { yml: 'yaml', toml: 'ini', conf: 'ini', cfg: 'ini', bash: 'sh', zsh: 'sh' }

function parse(text, options = {}) {
  const name = typeof options === 'string' ? options : options.ext || options.name || options.relPath || 'plain'
  const lang = name.split('.').at(-1).toLowerCase()
  const lines = sourceLines(text)
  const pattern = patterns[aliases[lang] ?? lang]
  const headings = lang === 'json' ? jsonHeadings(text) : []
  let cursor = 0
  for (const [i, line] of lines.entries()) {
    line.number = i + 1
    if (pattern instanceof RegExp) {
      const match = pattern.exec(line.raw)
      if (match) headings.push({ title: (match[1] ?? match[2]).trim(), level: 1,
        start: line.start, offset: match[0].length })
    }
    while (cursor < headings.length && headings[cursor].start < line.end) {
      headings[cursor++].line = line.number
    }
  }
  const block = { type: 'code-document', lang, lines, code: text, start: 0, end: text.length }
  return parsedDocument('code', text, lines, makeOutline(text, headings), [block])
}

export const codeAdapter = { kind: 'code', parse }
export default codeAdapter
