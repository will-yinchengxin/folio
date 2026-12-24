import { insertCompletionText, pickedCompletion, type CompletionSource } from '@codemirror/autocomplete'
import { localDate } from '../../utils/templates'
import type { Tag } from '../../types/api'
import { inMarkdownCode } from './wikilinkCompletion'

const blocks = [
  ['一级标题', 'h1 heading', '# '],
  ['二级标题', 'h2 heading', '## '],
  ['三级标题', 'h3 heading', '### '],
  ['任务列表', 'todo task', '- [ ] '],
  ['表格', 'table', '| 列一 | 列二 |\n| --- | --- |\n|  |  |\n'],
  ['代码块', 'code fence', '```\n\n```\n'],
  ['Callout 提示框', 'callout note', '> [!NOTE]\n> '],
  ['Mermaid 流程图', 'mermaid diagram flowchart', '```mermaid\nflowchart TD\n  A[开始] --> B[结束]\n```\n'],
  ['公式块', 'math formula', '$$\n\n$$\n'],
  ['分割线', 'divider rule', '---\n'],
  ['今日日期', 'date today', null],
] as const

export const slashCompletion: CompletionSource = context => {
  const match = context.matchBefore(/(?:^|\s)\/[\p{L}\p{N}_-]*$/u)
  if (!match || inMarkdownCode(context)) return null
  const slash = match.from + match.text.indexOf('/')
  const term = match.text.slice(match.text.indexOf('/') + 1).toLowerCase()
  return {
    from: slash,
    filter: false,
    options: blocks.filter(([label, aliases]) => `${label} ${aliases}`.toLowerCase().includes(term))
      .map(([label, , block]) => ({
        label, type: 'keyword',
        apply(view, completion, from, to) {
          const line = view.state.doc.lineAt(from)
          const before = view.state.sliceDoc(line.from, from)
          const after = view.state.sliceDoc(to, line.to)
          const body = block ?? localDate()
          const prefix = block !== null && before.trim() ? '\n\n' : ''
          const suffix = block !== null && after.trim() && !body.endsWith('\n') ? '\n' : ''
          view.dispatch({ ...insertCompletionText(view.state, prefix + body + suffix, from, to),
            annotations: pickedCompletion.of(completion) })
        },
      })),
  }
}

export function tagCompletion(tags: Tag[]): CompletionSource {
  return context => {
    const match = context.matchBefore(/(?:^|\s)#[\p{L}\p{M}\p{N}_/-]*$/u)
    if (!match || inMarkdownCode(context)) return null
    const hash = match.from + match.text.indexOf('#')
    const term = context.state.sliceDoc(hash + 1, context.pos).toLowerCase()
    const options = tags.map(item => ({ ...item, rank: item.tag.toLowerCase().indexOf(term) }))
      .filter(item => item.rank >= 0)
      .sort((a, b) => a.rank - b.rank || Number(b.tag.toLowerCase() === term) - Number(a.tag.toLowerCase() === term) ||
        b.count - a.count || a.tag.localeCompare(b.tag))
      .slice(0, 60)
      .map(({ tag }) => ({ label: '#' + tag, type: 'constant' }))
    const line = context.state.doc.lineAt(context.pos)
    const rest = context.state.sliceDoc(context.pos, line.to).match(/^[\p{L}\p{M}\p{N}_/-]*/u)?.[0] ?? ''
    return options.length ? { from: hash, to: context.pos + rest.length, filter: false, options } : null
  }
}
