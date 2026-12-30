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

export function cleanTable(table: HTMLTableElement): HTMLTableElement {
  const clone = stripFindMarks(table) as HTMLTableElement
  for (const control of clone.querySelectorAll('button, .reader-controls')) {
    control.replaceWith(...(control.matches('button.wiki-link') ? control.childNodes : []))
  }
  for (const element of [clone, ...clone.querySelectorAll('*')]) {
    for (const attribute of Array.from(element.attributes)) {
      if (/^(?:data-|on|aria-(?:haspopup|describedby|label)$)|^(?:tabindex|role|contenteditable|title)$/.test(attribute.name)) {
        element.removeAttribute(attribute.name)
      }
    }
  }
  return clone
}

export async function copyTableContent(
  table: HTMLTableElement, notify: (message: string) => void, isCurrent: () => boolean = () => true,
): Promise<boolean> {
  if (!isCurrent()) return false
  const clean = cleanTable(table)
  const tsv = tableToTsv(clean)
  try {
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([clean.outerHTML], { type: 'text/html' }),
        'text/plain': new Blob([tsv], { type: 'text/plain' }),
      })])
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
