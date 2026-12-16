import remarkFrontmatter from 'remark-frontmatter'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import type { Root } from 'mdast'
import type { DocKind } from '../../types/api'

export const markdownParser = unified().use(remarkParse).use(remarkFrontmatter).use(remarkGfm).use(remarkMath).freeze()

export interface Section {
  key: string
  text: string
  level: number
  line: number
  endLine: number
  parent: number | null
  start: number
  end: number
}
type Title = Pick<Section, 'line' | 'level' | 'text'>
export const command = /^(?:\$\s+|(?:ssh|git|curl|kubectl|adb|scrcpy|docker|npm|pnpm|yarn|brew|python3?|scp|rsync|chmod|launchctl)(?:\s|$)|\/(?:Users|opt)\/)/
export const divider = /^[#=*_\- ]{3,}$/

export function txtBlocks(lines: string[]) {
  const blocks: { line: number; raw: string; title?: string; level?: number; command?: boolean; fence?: boolean }[] = []
  for (let i = 0; i < lines.length; i++) {
    const start = i
    const raw = lines[i]
    const match = /^(#+)(.*)$/.exec(raw)
    if (match && (match[1].length >= 7 || /^\s/.test(match[2]))) {
      const title = match[2].trim().replace(/^[-#=]+/, '').replace(/\s+[-#=]+$/, '').trim()
      if (title && !divider.test(title)) {
        blocks.push({ line: i + 1, raw, title, level: match[1] === '##' ? 2 : 1 })
        continue
      }
    }
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(raw)?.[1]
    const shell = command.test(raw.trim())
    if (fence) {
      const close = new RegExp('^ {0,3}' + fence[0] + '{' + fence.length + ',}\\s*$')
      while (i + 1 < lines.length && !close.test(lines[++i])) { /* consume fence */ }
    } else if (shell) {
      while (i + 1 < lines.length && lines[i].endsWith('\\')) i++
    }
    blocks.push({ line: start + 1, raw: lines.slice(start, i + 1).join('\n'), command: shell, fence: !!fence })
  }
  return blocks
}

function codeTitles(lines: string[], ext: string) {
  const titles: Title[] = []
  let depth = 0
  const pattern = /^(ini|conf|cfg|toml)$/.test(ext) ? /^\s*\[\[?([^\]]+)\]\]?/ :
    /^(yaml|yml)$/.test(ext) ? /^(?![#\s-])("[^"]+"|'[^']+'|[^:#]+):(?:\s|$)/ :
    /^\s*(?:(?:export |async )*(?:class|function|def|fn|func|interface|struct|type)\s+([\w.-]+)|([\w.-]+)\s*\(\s*\)\s*\{|(create\s+(?:table|view|function)\s+\S+))/i
  lines.forEach((raw, i) => {
    if (ext === 'json') {
      for (const [token] of raw.matchAll(/"(?:\\.|[^"\\])*"\s*:?|[{}[\]]/g)) {
        if (token === '{' || token === '[') depth++
        else if (token === '}' || token === ']') depth--
        else if (depth === 1 && token.endsWith(':')) {
          try { titles.push({ line: i + 1, level: 1, text: JSON.parse(token.slice(0, -1)) }) }
          catch { /* unfinished key */ }
        }
      }
    } else {
      const m = pattern.exec(raw)
      if (m) titles.push({ line: i + 1, level: 1, text: (m[1] ?? m[2] ?? m[3]).trim() })
    }
  })
  return titles
}

export function parseOutline(source: string, kind: DocKind, ext = '', parsed?: Root): Section[] {
  const bom = Number(source.startsWith('\uFEFF'))
  const text = source.slice(bom)
  const offsets = [bom]
  for (const eol of source.matchAll(/\r\n?|\n/g)) offsets.push(eol.index + eol[0].length)
  const lines = text.split(/\r\n?|\n/)
  const titles: Title[] = kind === 'markdown' ? (parsed ?? markdownParser.parse(text)).children.flatMap(node => {
    if (node.type !== 'heading' || !node.position) return []
    const { start, end } = node.position
    const title = start.line === end.line
      ? lines[start.line - 1].trim().replace(/^#{1,6}(?:\s+|$)/, '').replace(/\s+#+$/, '').trim()
      : lines.slice(start.line - 1, end.line - 1).join(' ').trim()
    return [{ line: start.line, level: node.depth, text: title || '无标题' }]
  }) : kind === 'structured-txt' ? txtBlocks(lines).flatMap(b => b.title ?
    [{ line: b.line, level: b.level!, text: b.title }] : []) : codeTitles(lines, ext.replace(/^\./, '').toLowerCase())
  const sections: Section[] = []
  const stack: number[] = []
  const counts = new Map<string, number>()
  for (const title of titles) {
    const start = offsets[title.line - 1]
    while (stack.length && (kind !== 'markdown' || sections[stack.at(-1)!].level >= title.level)) {
      const section = sections[stack.pop()!]
      section.end = start
      section.endLine = title.line - 1
    }
    const count = (counts.get(title.text) ?? 0) + 1
    counts.set(title.text, count)
    sections.push({ ...title, start, end: source.length, endLine: lines.length - Number(lines.at(-1) === ''),
      parent: stack.at(-1) ?? null, key: title.text + '|' + count })
    stack.push(sections.length - 1)
  }
  return sections
}
