import { MapMode, StateEffect, StateField, Transaction } from '@codemirror/state'
import { Decoration, EditorView, WidgetType } from '@codemirror/view'
import { uploadImageDetailed, uploadNotice } from './imageUpload'
import type { ApiClient } from '../../api/client'

const add = StateEffect.define<{ id: number; pos: number }>()
const remove = StateEffect.define<number>()
let nextId = 0

class UploadWidget extends WidgetType {
  toDOM() {
    const node = document.createElement('span')
    node.className = 'cm-image-upload'
    node.setAttribute('role', 'status')
    node.textContent = '正在上传图片…'
    return node
  }
}

export const imagePlaceholders = StateField.define<ReadonlyMap<number, number>>({
  create: () => new Map(),
  update(positions, transaction) {
    if (transaction.annotation(Transaction.remote)) return new Map()
    if (!transaction.docChanged && !transaction.effects.some(effect => effect.is(add) || effect.is(remove))) return positions
    const mapped = new Map<number, number>()
    for (const [id, pos] of positions) {
      const next = transaction.changes.mapPos(pos, 1, MapMode.TrackDel)
      if (next !== null) mapped.set(id, next)
    }
    for (const effect of transaction.effects) {
      if (effect.is(add)) mapped.set(effect.value.id, effect.value.pos)
      if (effect.is(remove)) mapped.delete(effect.value)
    }
    return mapped
  },
  provide: field => EditorView.decorations.from(field, positions =>
    Decoration.set([...positions.values()].map(pos => Decoration.widget({ widget: new UploadWidget(), side: 1 }).range(pos)), true)),
})

export function insertImageUploads(view: EditorView, files: File[], pos: number, docId: string, options: {
  upload: ApiClient['uploadAsset']
  active(): boolean
  notify(message: string): void
  refresh(): void
}) {
  const id = ++nextId
  view.dispatch({ effects: add.of({ id, pos }) })
  const getPosition = () => options.active() ? view.state.field(imagePlaceholders).get(id) : undefined

  void (async () => {
    let inserted = false
    let failed = false
    let notice: string | null = null
    try {
      for (const file of files) {
        if (getPosition() === undefined || view.state.readOnly) break
        try {
          const uploaded = await uploadImageDetailed(file, docId, false, options.upload)
          const from = getPosition()
          if (from === undefined || view.state.readOnly) break
          const changes = view.state.changes({ from, insert: (inserted ? '\n' : '') + uploaded.markdown })
          view.dispatch({ changes, selection: view.state.selection.map(changes, 1) })
          inserted = true
          notice = uploadNotice(uploaded) ?? notice
        } catch (error) {
          failed = true
          if (getPosition() !== undefined) options.notify(error instanceof Error ? error.message : '图片上传失败，请重试')
        }
      }
    } finally {
      if (getPosition() !== undefined) {
        view.dispatch({ effects: remove.of(id) })
        if (notice && !failed) options.notify(notice)
        if (inserted) options.refresh()
      }
    }
  })()
}
