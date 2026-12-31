import { isExternalDoc, isExternalDocId } from '../types/api'
import type { DocKind } from '../types/api'
import { copyRichText } from './clipboard'
import { documentName, errorMessage, type Workbench } from '../store/workbenchStore'
import { documentDirectory } from './document'

type ExportStore = Pick<Workbench, 'tabs' | 'roots' | 'readImage' | 'notify' | 'api'>

export function shareActions(docId: string, kind: DocKind, getState: () => ExportStore) {
  const actions = [{
    label: '复制为富文本', alias: 'copy rich text html wechat feishu', enabled: true,
    run: async () => {
      const { tabs, roots, readImage, notify } = getState()
      const tab = tabs.find(item => item.id === docId)
      const doc = tab?.document?.doc
      if (!tab || !doc) return
      const html = import('./export').then(({ buildRichTextHtml }) =>
        buildRichTextHtml(tab.text, doc.kind, path => readImage(docId, path), doc.ext, {
          documentDir: documentDirectory(doc, roots), allowCentralizedAssets: !isExternalDoc(doc),
        }))
      await copyRichText(html, tab.text, notify)
    },
  }]
  if (!isExternalDocId(docId) && (kind === 'markdown' || kind === 'structured-txt')) actions.push({
    label: '导出标准 Markdown (.zip)', alias: 'export markdown zip portable assets', enabled: true,
    run: async () => {
      const { tabs, api, notify } = getState()
      const tab = tabs.find(item => item.id === docId)
      if (!tab?.document) return
      const { assetCount, warningCount } = await api.exportPortableMarkdown(docId, tab.text)
      const warning = warningCount ? `，有 ${warningCount} 张图片未能打包` : ''
      notify(`已导出标准 Markdown（含 ${assetCount} 张图片${warning}）`)
    },
  })
  return actions
}

export async function exportTab(docId: string, getState: () => ExportStore) {
  const { tabs, roots, readImage, notify } = getState()
  const tab = tabs.find(item => item.id === docId)
  const doc = tab?.document?.doc
  if (!tab || !doc) return
  try {
    const { downloadHtml } = await import('./export')
    await downloadHtml(documentName(tab), tab.text, doc.kind, path => readImage(docId, path), doc.ext, {
      documentDir: documentDirectory(doc, roots), allowCentralizedAssets: !isExternalDoc(doc),
    })
  } catch (error) { notify(errorMessage(error)) }
}

export async function printTab(docId: string, getState: () => Workbench) {
  const { tabs, roots, notify, bootstrapEpoch, prefs, assetUrl } = getState()
  const tab = tabs.find(item => item.id === docId)
  const doc = tab?.document?.doc
  if (!tab || !doc) return
  const snapshot = { docId, title: documentName(tab), text: tab.text, kind: doc.kind, ext: doc.ext,
    theme: prefs.theme, bootstrapEpoch, assetUrl,
    documentDir: documentDirectory(doc, roots), allowCentralizedAssets: !isExternalDoc(doc) }
  try {
    const { printPdf } = await import('./export')
    await printPdf(snapshot, () => getState().bootstrapEpoch === snapshot.bootstrapEpoch)
  } catch (error) { notify(errorMessage(error)) }
}
