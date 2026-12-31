import { isEmbeddedImage } from './markdownPipeline'

export function stripFindMarks(root: HTMLElement): HTMLElement {
  const clone = root.cloneNode(true) as HTMLElement
  for (const mark of clone.querySelectorAll('mark.find-hit, mark.current-hit')) {
    mark.replaceWith(...mark.childNodes)
  }
  return clone
}

function normalizedText(cell: HTMLTableCellElement): string {
  return (cell.textContent ?? '').replace(/\s+/g, ' ').trim()
}

function cellText(cell: HTMLTableCellElement): string {
  if (!cell.childElementCount) return normalizedText(cell)
  const clone = cell.cloneNode(true) as HTMLTableCellElement
  for (const math of clone.querySelectorAll('.katex')) {
    const tex = math.querySelector('annotation[encoding="application/x-tex"]')?.textContent
    math.replaceWith(tex || math.querySelector('.katex-html')?.textContent || math.textContent || '')
  }
  for (const image of clone.querySelectorAll('img')) image.replaceWith(image.alt)
  for (const br of clone.querySelectorAll('br')) br.replaceWith(' ')
  return normalizedText(clone)
}

const maxSpan = 64

function tableGrid(table: HTMLTableElement) {
  const rows: HTMLTableCellElement[][] = []
  const alignments: string[] = []
  const occupiedUntil: number[] = []
  let cols = 0
  let section: HTMLElement | null = null
  for (const row of table.rows) {
    // Row spans end at the row group boundary, including rowspan="0".
    if (section !== row.parentElement) {
      section = row.parentElement
      occupiedUntil.length = 0
    }
    const cells: HTMLTableCellElement[] = []
    const index = rows.length
    let column = 0
    for (const cell of row.cells) {
      while (occupiedUntil[column] > index) column++
      cells[column] = cell
      const end = column + Math.min(cell.colSpan, maxSpan)
      const until = index + Math.min(cell.rowSpan || maxSpan, maxSpan)
      for (; column < end; column++) {
        occupiedUntil[column] = Math.max(occupiedUntil[column] ?? 0, until)
        if (index === 0) alignments[column] = (cell.style.textAlign || cell.align).toLowerCase()
      }
    }
    cols = Math.max(cols, column)
    rows.push(cells)
  }
  return { rows, cols, alignments }
}

function rowText(row: HTMLTableCellElement[], cols: number) {
  // Only the top-left slot of a merged cell carries its value.
  return Array.from({ length: cols }, (_, i) => row[i] ? cellText(row[i]) : '')
}

export function tableToTsv(table: HTMLTableElement): string {
  const { rows, cols } = tableGrid(table)
  return rows.map(row => rowText(row, cols).join('\t')).join('\n')
}

export function tableToMarkdown(table: HTMLTableElement): string {
  const { rows, cols, alignments } = tableGrid(table)
  if (!cols) return ''
  const formatRow = (cells: string[]) => '| ' + cells.join(' | ') + ' |'
  const formatted = rows.map(row => {
    const escaped = rowText(row, cols).map(text => text.replace(/[\\|`*_\[\]~<>&]/g, '\\$&'))
    return formatRow(escaped)
  })
  const alignment = Array.from({ length: cols }, (_, index) => {
    switch (alignments[index]) {
      case 'left': return ':---'
      case 'center': return ':---:'
      case 'right': return '---:'
      default: return '---'
    }
  })
  formatted.splice(1, 0, formatRow(alignment))
  return formatted.join('\n')
}

export function tableDimensions(table: HTMLTableElement): { rows: number; cols: number } {
  const { rows, cols } = tableGrid(table)
  return { rows: rows.length, cols }
}

export function cleanTable(table: HTMLTableElement, prepareImage?: (image: HTMLImageElement) => void): HTMLTableElement {
  const clone = stripFindMarks(table) as HTMLTableElement
  for (const control of clone.querySelectorAll('button, .reader-controls')) {
    control.replaceWith(...(control.matches('button.wiki-link') ? control.childNodes : []))
  }
  if (prepareImage) clone.querySelectorAll('img').forEach(prepareImage)
  for (const element of [clone, ...clone.querySelectorAll('*')]) {
    for (const attribute of Array.from(element.attributes)) {
      if (/^(?:data-|on|aria-(?:haspopup|describedby|label)$)|^(?:tabindex|role|contenteditable|title)$/.test(attribute.name)) {
        element.removeAttribute(attribute.name)
      }
    }
  }
  return clone
}

type ReadImage = (path: string) => Promise<string>
const privateImageUrl = /\/api\/(?:v1\/assets\/raw|asset)(?:[/?#]|$)|token=/i

function prepareClipboardImage(image: HTMLImageElement, local: Map<string, HTMLImageElement[]>) {
  image.removeAttribute('srcset')
  const path = image.dataset.assetSrc
  const src = image.getAttribute('src') ?? ''
  if (path === undefined) {
    if (isEmbeddedImage(src)) return
    if (/^https?:\/\//i.test(src) && !privateImageUrl.test(src) && !privateImageUrl.test(image.src)) return
  }

  // Only the renderer's normalized path may authorize a read. Never reconstruct
  // one from a URL supplied by the document.
  image.removeAttribute('src')
  if (!path) {
    image.replaceWith(image.alt)
    return
  }
  const group = local.get(path)
  if (group) group.push(image)
  else local.set(path, [image])
}

async function embedTableImages(table: HTMLTableElement, local: Map<string, HTMLImageElement[]>,
  isCurrent: () => boolean, readImage?: ReadImage) {
  for (const [path, images] of local) {
    let data: string | undefined
    try { data = await readImage?.(path) }
    catch { /* Use the alt text for unavailable files. */ }
    if (!isCurrent()) throw new Error('Table copy superseded')
    const embedded = data && isEmbeddedImage(data) ? data : undefined
    for (const image of images) {
      if (embedded) image.src = embedded
      else image.replaceWith(image.alt)
    }
  }
  return new Blob([table.outerHTML], { type: 'text/html' })
}

export async function copyTableContent(
  table: HTMLTableElement, notify: (message: string) => void, isCurrent: () => boolean = () => true,
  readImage?: ReadImage,
): Promise<boolean> {
  if (!isCurrent()) return false
  const local = new Map<string, HTMLImageElement[]>()
  const clean = cleanTable(table, image => prepareClipboardImage(image, local))
  const tsv = tableToTsv(clean)
  try {
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      // WebKit needs the write during the click, even while local images load.
      const html = local.size
        ? embedTableImages(clean, local, isCurrent, readImage)
        : new Blob([clean.outerHTML], { type: 'text/html' })
      if (html instanceof Promise) void html.catch(() => {})
      const write = navigator.clipboard.write([new ClipboardItem({
        'text/html': html,
        'text/plain': new Blob([tsv], { type: 'text/plain' }),
      })])
      await Promise.all([write, html])
      return isCurrent()
    }
  } catch { /* Some WebViews expose rich clipboard writes but reject them. */ }
  if (!isCurrent()) return false
  try {
    await navigator.clipboard.writeText(tsv)
    return isCurrent()
  } catch {
    if (isCurrent()) notify('无法访问剪贴板，请手动复制')
    return false
  }
}
