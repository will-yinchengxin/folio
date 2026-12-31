import { isExternalDoc } from '../types/api'
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useWorkbench, useWorkbenchStore } from '../store/workbenchStore'
import { documentDirectory, documentStats, renderDocument } from '../utils/document'
import { parseOutline } from '../features/outline/outlineParser'

function usePreview(outlineVisible: boolean) {
  const store = useWorkbenchStore()
  const view = useWorkbench(state => state.view)
  const { id, text, kind, ext, readOnly, documentDir, allowCentralizedAssets, externalGeneration, defer } = useWorkbench(useShallow(state => {
    const tab = state.tabs.find(item => item.id === state.activeDocId)
    const doc = tab?.document?.doc
    return { id: doc?.docId, text: tab?.text ?? '', kind: doc?.kind, ext: doc?.ext, readOnly: doc?.readOnly,
      documentDir: doc && documentDirectory(doc, state.roots), allowCentralizedAssets: !isExternalDoc(doc),
      externalGeneration: tab?.externalGeneration,
      defer: state.view !== 'read' && !!tab?.dirty && !tab.saving }
  }))
  const source = useMemo(() => ({ id, view, text, kind, ext, readOnly, documentDir, allowCentralizedAssets, externalGeneration }),
    [id, view, text, kind, ext, readOnly, documentDir, allowCentralizedAssets, externalGeneration])
  const [deferred, setDeferred] = useState(source)
  const sameDocument = deferred.id === id && deferred.view === view && deferred.kind === kind &&
    deferred.ext === ext && deferred.readOnly === readOnly && deferred.documentDir === documentDir &&
    deferred.allowCentralizedAssets === allowCentralizedAssets && deferred.externalGeneration === externalGeneration
  useEffect(() => {
    if (!sameDocument || !defer) { setDeferred(source); return }
    const timer = setTimeout(() => setDeferred(source), 120)
    return () => clearTimeout(timer)
  }, [source, sameDocument, defer])
  const preview = sameDocument && defer ? deferred : source
  const content = useMemo(() => view === 'edit' || !preview.kind ? null : renderDocument(preview.text, preview.kind, {
    interactive: true, ext: preview.ext, readOnly: preview.readOnly,
    documentDir: preview.documentDir, allowCentralizedAssets: preview.allowCentralizedAssets,
    assetUrl: preview.id ? path => store.getState().assetUrl(preview.id!, path) : undefined,
  }), [preview, store, view])
  const headings = useMemo(() => content?.headings ?? (outlineVisible && preview.kind
    ? parseOutline(preview.text, preview.kind, preview.ext) : []), [content, outlineVisible, preview])
  const stats = useMemo(() => documentStats(preview.text), [preview.text])
  return useMemo(() => ({ content, preview, headings, stats }), [content, preview, headings, stats])
}

const PreviewContext = createContext<ReturnType<typeof usePreview> | null>(null)

export function DocumentPreview({ outlineVisible, children }: { outlineVisible: boolean; children: ReactNode }) {
  const preview = usePreview(outlineVisible)
  return <PreviewContext.Provider value={preview}>{children}</PreviewContext.Provider>
}

export function useDocumentPreview() {
  return useContext(PreviewContext)!
}
