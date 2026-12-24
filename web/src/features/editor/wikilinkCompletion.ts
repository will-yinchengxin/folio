import type { CompletionContext } from '@codemirror/autocomplete'
import { syntaxTree } from '@codemirror/language'
import type { FileNode, RootNode, TreeNode } from '../../types/api'

export function inMarkdownCode(context: CompletionContext) {
  for (let node = syntaxTree(context.state).resolveInner(context.pos, -1); node; ) {
    if (/^(FencedCode|CodeBlock|InlineCode|CodeText)$/.test(node.name)) return true
    if (!node.parent) break
    node = node.parent
  }
  return false
}

export function wikilinkCompletion(tree: RootNode[]) {
  const files: FileNode[] = []
  function visit(node: RootNode | TreeNode) {
    if (node.type === 'file') files.push(node)
    else node.children.forEach(visit)
  }
  tree.forEach(visit)
  return (context: CompletionContext) => {
    const match = context.matchBefore(/\[\[[^\[\]\n|]*$/)
    if (!match || inMarkdownCode(context)) return null
    const query = match.text.slice(2).toLowerCase()
    const closing = context.state.sliceDoc(context.pos, context.pos + 2).match(/^\]{0,2}/)![0]
    return {
      from: match.from + 2, to: context.pos + closing.length, filter: false,
      options: files.filter(file => file.relPath.toLowerCase().includes(query)).slice(0, 80).map(file => ({
        label: file.name, detail: file.relPath, type: 'text', apply: file.relPath + ']]',
      })),
    }
  }
}
