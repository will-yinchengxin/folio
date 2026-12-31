import { isExternalDoc, type DocKind, type DocumentDto, type Root } from '../types/api'
import { markdownParser, parseOutline, type Section } from '../features/outline/outlineParser'
import { cleanHtml, markdownFeatures, markdownHtml, type RenderOptions } from '../features/reader/markdownPipeline'
import { txtHtml } from '../features/reader/TxtReader'
import { codeHtml, loadCodeHighlight } from '../features/reader/CodeReader'
export { escapeHtml, isEmbeddedImage } from '../features/reader/markdownPipeline'

export interface RenderedDocument { html: string; headings: Section[]; assetPaths: string[]; bodyLine: number; enhanced?: Promise<RenderedDocument> }

export function documentDirectory(doc: DocumentDto, roots: readonly Pick<Root, 'id' | 'path'>[]): string | undefined {
  if (isExternalDoc(doc)) {
    const path = doc.externalPath
    if (!path?.startsWith('/')) return undefined
    return path.slice(0, path.lastIndexOf('/')).replace(/\/+$/, '') || '/'
  }
  const root = roots.find(item => item.id === doc.rootId)?.path
  if (!root) return undefined
  const parent = doc.relPath.slice(0, Math.max(0, doc.relPath.lastIndexOf('/')))
  const base = root.replace(/\/+$/, '')
  return parent ? base + '/' + parent : base || '/'
}

export function renderDocument(text: string, kind: DocKind, options: RenderOptions = {}): RenderedDocument {
  const tree = kind === 'markdown' ? markdownParser.parse(text) : undefined
  const headings = parseOutline(text, kind, options.ext, tree)
  const features = tree && markdownFeatures(tree)
  const pending = features?.pending ?? (kind === 'code' ? loadCodeHighlight(options.ext) : undefined)
  const front = tree?.children[0]
  const bodyLine = front?.type === 'yaml' && front.position ? front.position.end.line + 1 : 1
  const render = (): RenderedDocument => {
    const raw = tree ? markdownHtml(tree, features) :
      kind === 'structured-txt' ? txtHtml(text, options.interactive) : codeHtml(text, options.ext)
    return { ...cleanHtml(raw, kind === 'markdown', options), headings, bodyLine }
  }
  const basic = render()
  if (pending) basic.enhanced = pending.then(render).catch(() => basic)
  return basic
}

export function documentStats(text: string) {
  const units = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{M}\p{N}]+/gu) ?? []
  const words = units.reduce((count, unit) => {
    const cjk = unit.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu)?.length ?? 0
    return count + cjk + (unit.length > cjk ? 1 : 0)
  }, 0)
  return { words, minutes: words ? Math.ceil(words / 240) : 0, lines: text ? text.split('\n').length : 0 }
}
