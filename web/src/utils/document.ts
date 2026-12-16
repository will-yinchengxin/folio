import type { DocKind } from '../types/api'
import { markdownParser, parseOutline, type Section } from '../features/outline/outlineParser'
import { cleanHtml, markdownHtml, type RenderOptions } from '../features/reader/markdownPipeline'
import { txtHtml } from '../features/reader/TxtReader'
import { codeHtml } from '../features/reader/CodeReader'
export { escapeHtml, isEmbeddedImage } from '../features/reader/markdownPipeline'

export interface RenderedDocument { html: string; headings: Section[]; assetPaths: string[]; bodyLine: number }

export function renderDocument(text: string, kind: DocKind, options: RenderOptions = {}): RenderedDocument {
  const tree = kind === 'markdown' ? markdownParser.parse(text) : undefined
  const headings = parseOutline(text, kind, options.ext, tree)
  const raw = tree ? markdownHtml(tree) :
    kind === 'structured-txt' ? txtHtml(text, options.interactive) : codeHtml(text, options.ext)
  const front = tree?.children[0]
  const bodyLine = front?.type === 'yaml' && front.position ? front.position.end.line + 1 : 1
  return { ...cleanHtml(raw, kind === 'markdown', options), headings, bodyLine }
}

export function documentStats(text: string) {
  const units = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{M}\p{N}]+/gu) ?? []
  const words = units.reduce((count, unit) => {
    const cjk = unit.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu)?.length ?? 0
    return count + cjk + (unit.length > cjk ? 1 : 0)
  }, 0)
  return { words, minutes: words ? Math.ceil(words / 240) : 0, lines: text ? text.split('\n').length : 0 }
}
