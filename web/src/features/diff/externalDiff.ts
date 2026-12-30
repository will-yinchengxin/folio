import type { Diff, DiffLine } from '../../types/api'

const maxCharacters = 500_000
const maxLines = 6_000
const maxLineLength = 8_000

function countLinesWithinBudget(text: string, remaining: number): number | null {
  let count = 0, length = 0
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code === 10 || code === 13) {
      if (++count > remaining) return null
      if (code === 13 && text.charCodeAt(index + 1) === 10) index++
      length = 0
    } else if (++length > maxLineLength) return null
  }
  if (length) count++
  return count <= remaining ? count : null
}

// The external-file API exposes versioned reads and saves. Compare the exact
// disk snapshot obtained for the overwrite confirmation.
export function externalDiff(disk: string, draft: string): Diff | null {
  if (disk.length + draft.length > maxCharacters) return null
  const diskLines = countLinesWithinBudget(disk, maxLines)
  if (diskLines === null || countLinesWithinBudget(draft, maxLines - diskLines) === null) return null
  const lines = (text: string) => text.replace(/\r\n?/g, '\n').match(/[^\n]*\n|[^\n]+$/g) ?? []
  const old = lines(disk), next = lines(draft)
  let start = 0
  while (start < old.length && old[start] === next[start]) start++
  let oldEnd = old.length, nextEnd = next.length
  while (oldEnd > start && nextEnd > start && old[oldEnd - 1] === next[nextEnd - 1]) {
    oldEnd--
    nextEnd--
  }
  const removedRange = oldEnd - start, addedRange = nextEnd - start
  const width = addedRange + 1, height = removedRange + 1
  // Keep both the alignment and the rendered diff bounded for large changes.
  if (height * width > 1_000_000 || removedRange + addedRange > 4000) return null
  const diff: Diff = { hasChanges: removedRange + addedRange > 0, added: 0, removed: 0, hunks: [] }
  if (!diff.hasChanges) return diff

  const matches = new Uint16Array(width * height)
  for (let i = removedRange - 1; i >= 0; i--) {
    for (let j = addedRange - 1; j >= 0; j--) {
      const index = i * width + j
      matches[index] = old[start + i] === next[start + j] ? 1 + matches[index + width + 1] :
        Math.max(matches[index + 1], matches[index + width])
    }
  }

  const rows: DiffLine[] = []
  const oldLast = old.at(-1), nextLast = next.at(-1)
  const newlineChanged = oldLast !== undefined && nextLast !== undefined && oldLast !== nextLast &&
    oldLast.replace(/\n$/, '') === nextLast.replace(/\n$/, '')
  let i = Math.max(0, start - 3), j = i
  function line(type: DiffLine['type']) {
    const oldLine = type === 'add' ? null : ++i
    const newLine = type === 'del' ? null : ++j
    const source = type === 'add' ? next[j - 1] : old[i - 1]
    let text = source.replace(/\n$/, '')
    if (newlineChanged && ((type === 'del' && i === old.length) || (type === 'add' && j === next.length))) {
      text += source.endsWith('\n') ? '（末尾含换行符）' : '（末尾无换行符）'
    }
    rows.push({ type, oldLine, newLine, text })
  }
  while (i < start) line('context')
  while (i < oldEnd || j < nextEnd) {
    if (i < oldEnd && j < nextEnd && old[i] === next[j]) line('context')
    else {
      const index = (i - start) * width + j - start
      if (i < oldEnd && (j === nextEnd || matches[index + width] >= matches[index + 1])) {
        line('del')
        diff.removed++
      } else {
        line('add')
        diff.added++
      }
    }
  }
  while (i < Math.min(old.length, oldEnd + 3)) line('context')

  let from = 0, lastChange = -1
  function hunk(to: number) {
    const lines = rows.slice(from, to)
    const oldLines = lines.flatMap(row => row.oldLine ?? [])
    const newLines = lines.flatMap(row => row.newLine ?? [])
    diff.hunks.push({
      header: `@@ -${oldLines[0] ?? 0},${oldLines.length} +${newLines[0] ?? 0},${newLines.length} @@`,
      lines,
    })
  }
  rows.forEach((row, index) => {
    if (row.type === 'context') return
    if (lastChange !== -1 && index - lastChange > 7) {
      hunk(lastChange + 4)
      from = index - 3
    }
    lastChange = index
  })
  hunk(rows.length)
  return diff
}
