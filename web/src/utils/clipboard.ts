export async function copyText(text: string, notify: (message: string) => void) {
  try { await navigator.clipboard.writeText(text); notify('已复制') }
  catch { notify('无法访问剪贴板，请手动复制') }
}

function copySelection(html: string, plainText: string) {
  const selection = window.getSelection()
  if (!selection || !document.execCommand) return false
  const ranges = Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i).cloneRange())
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection
  const focused = document.activeElement
  const node = document.createElement('div')
  node.setAttribute('contenteditable', 'true')
  node.style.cssText = 'position:fixed;left:-10000px;top:0;user-select:text'
  // The caller supplies the sanitized, non-interactive document fragment.
  node.innerHTML = html
  node.addEventListener('copy', event => {
    if (!event.clipboardData) return
    event.clipboardData.setData('text/html', html)
    event.clipboardData.setData('text/plain', plainText)
    event.preventDefault()
  })
  try {
    document.body.append(node)
    node.focus({ preventScroll: true })
    selection.selectAllChildren(node)
    return document.execCommand('copy')
  } finally {
    node.remove()
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true })
    selection.removeAllRanges()
    if (ranges.length === 1 && anchorNode && focusNode && selection.setBaseAndExtent) {
      selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset)
    } else {
      for (const range of ranges) selection.addRange(range)
    }
  }
}

export async function copyRichText(html: string | Promise<string>, plainText: string, notify: (message: string) => void): Promise<boolean> {
  let copied = false
  try {
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      const htmlBlob = (markup: string) => new Blob([markup], { type: 'text/html' })
      const rich = typeof html === 'string' ? htmlBlob(html) : html.then(htmlBlob)
      // WebKit requires the clipboard call while the click is still active.
      // The promised HTML can finish after the export chunk and assets load.
      if (rich instanceof Promise) void rich.catch(() => {})
      const write = navigator.clipboard.write([new ClipboardItem({
        'text/html': rich,
        'text/plain': new Blob([plainText], { type: 'text/plain' }),
      })])
      await Promise.all([write, html])
      copied = true
    }
  } catch { /* WebViews may expose the API but deny the write. */ }
  if (!copied) {
    const markup = await html
    try { copied = copySelection(markup, plainText) }
    catch { /* Both clipboard mechanisms are unavailable. */ }
  }
  notify(copied ? '已复制为富文本' : '复制富文本失败，请改用导出 HTML 或手动复制')
  return copied
}
