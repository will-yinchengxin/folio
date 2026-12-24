import { Bold, Code, Heading2, Highlighter, Italic, Link, ListChecks, Minus, Strikethrough, Table } from 'lucide-react'
import { EditorSelection } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'

export const inlineFormats = [
  { label: '加粗', icon: Bold, prefix: '**', suffix: '**' },
  { label: '斜体', icon: Italic, prefix: '*', suffix: '*' },
  { label: '代码', icon: Code, prefix: '`', suffix: '`' },
  { label: '删除线', icon: Strikethrough, prefix: '~~', suffix: '~~' },
  { label: '链接', icon: Link, prefix: '[', suffix: '](https://)' },
  { label: '高亮', icon: Highlighter, prefix: '==', suffix: '==' },
] as const

export const markdownFormats = [
  { label: '标题', icon: Heading2, prefix: '## ', line: true },
  ...inlineFormats,
  { label: '任务', icon: ListChecks, prefix: '- [ ] ', line: true },
  { label: '表格', icon: Table, prefix: '\n| 列一 | 列二 |\n| --- | --- |\n|  |  |\n' },
  { label: '分隔线', icon: Minus, prefix: '\n\n---\n\n' },
] as const

export function applyFormat(view: EditorView, { prefix, suffix = '', line = false }: {
  prefix: string; suffix?: string; line?: boolean
}) {
  if (view.state.readOnly) return
  const starts = new Set<number>()
  const transaction = view.state.changeByRange(range => {
    if (line) {
      const from = view.state.doc.lineAt(range.from).from
      if (starts.has(from)) return { range }
      starts.add(from)
      return {
        changes: { from, insert: prefix },
        range: EditorSelection.range(range.anchor + prefix.length, range.head + prefix.length),
      }
    }
    const { from, to } = range
    const selected = view.state.sliceDoc(from, to)
    return {
      changes: { from, to, insert: prefix + selected + suffix },
      range: EditorSelection.range(range.anchor + prefix.length, range.head + prefix.length),
    }
  })
  view.dispatch({ ...transaction, scrollIntoView: true, userEvent: 'input.format' })
  view.focus()
}
