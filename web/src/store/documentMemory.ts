import type { EditorState } from '@codemirror/state'

export const editorCacheLimit = 12

export interface CachedEditor {
  state: EditorState
  value: string
  kind: string
  path: string
  wrap: boolean
  mode: 'writing' | 'source'
  jumpSequence?: number
  scrollTop?: number
}

export interface ViewportHandoff { line: number; sequence: number }

export function createDocumentMemory() {
  const editors = new Map<string, CachedEditor>()
  const reading = new Map<string, { top: number; line?: number; jumpSequence?: number }>()
  return {
    takeEditor(id: string) {
      const editor = editors.get(id)
      editors.delete(id)
      return editor
    },
    saveEditor(id: string, editor: CachedEditor) {
      editors.delete(id)
      editors.set(id, editor)
      if (editors.size > editorCacheLimit) editors.delete(editors.keys().next().value!)
    },
    clearEditor: (id: string) => editors.delete(id),
    reading,
    close(id: string) { editors.delete(id); reading.delete(id) },
    clear() { editors.clear(); reading.clear() },
  }
}
