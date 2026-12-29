import type { FileNode, RootNode, TreeNode } from '../types/api'

export type Node = TreeNode | RootNode

export function matchesName(node: Node, term: string) {
  return node.name.toLocaleLowerCase().includes(term) ||
    (node.type === 'file' && node.relPath.toLocaleLowerCase().includes(term))
}

export function filterTree(tree: RootNode[], term: string) {
  let count = 0
  function prune<T extends Node>(node: T, inherited: boolean): T | null {
    const match = inherited || matchesName(node, term)
    if (node.type === 'file') {
      if (match) count++
      return match ? node : null
    }
    const children = node.children.map(child => prune(child, match)).filter(child => child !== null)
    return match || children.length ? { ...node, children } : null
  }
  const roots = tree.map(root => prune(root, !term)).filter(root => root !== null)
  return { roots, count }
}

export interface TreeRow {
  node: Node
  root: RootNode
  key: string
  depth: number
  parent: number
  position: number
  siblings: number
  open: boolean
  writable: boolean
}

export function visibleRows(roots: RootNode[], expanded: Record<string, boolean>, searching: boolean, files?: FileNode[]) {
  const rows: TreeRow[] = []
  function append(node: Node, root: RootNode, depth: number, parent: number, position: number, siblings: number) {
    const key = node.type === 'file' ? node.docId : root.id + ':' + (node.type === 'folder' ? node.relPath : '')
    const open = node.type !== 'file' && (expanded[key] ?? (searching || node.type === 'root'))
    const writable = root.exists && !root.readOnly && !node.readOnly && (parent < 0 || rows[parent].writable)
    const index = rows.length
    rows.push({ node, root, key, depth, parent, position, siblings, open, writable })
    if (node.type !== 'file' && open) node.children.forEach((child, i) => append(child, root, depth + 1, index, i + 1, node.children.length))
  }
  if (files) {
    const byId = new Map(roots.map(root => [root.id, root]))
    files.forEach((file, i) => {
      const root = byId.get(file.rootId)
      if (root) append(file, root, 0, -1, i + 1, files.length)
    })
  } else roots.forEach((root, i) => append(root, root, 0, -1, i + 1, roots.length))
  return rows
}
