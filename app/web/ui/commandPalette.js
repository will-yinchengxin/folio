import { attrs, badge, button, clear, el, highlightText, input } from './dom.js'
import { fileDialog, modal } from './dialogs.js'
import { icon } from './icons.js'

export function commandPalette(ctx) {
  const existing = document.querySelector('dialog.palette[open] input')
  if (existing) return existing.focus()
  const panel = modal('搜索与命令', 'palette')
  const search = input('搜索文件名、正文，或输入 > 执行命令', 'search')
  const list = attrs(el('div', 'results'), { role: 'listbox', id: 'suggestions' })
  attrs(search, { role: 'combobox', 'aria-controls': 'suggestions', 'aria-expanded': 'true' })
  panel.body.append(el('div', 'palette-input', icon('search', 21), search,
    button('close', '关闭搜索', panel.close)), list)
  for (const [label, ...keys] of [['选择', '↑', '↓'], ['打开', '↵'], ['关闭', 'Esc']])
    panel.foot.append(el('span', '', keys.map(key => el('kbd', '', key)), label))
  let selected, rows, timer, request
  function choose(index, scroll = false) {
    if (!rows.length) return
    rows[selected]?.setAttribute('aria-selected', false)
    selected = (index + rows.length) % rows.length
    const row = rows[selected]
    search.setAttribute('aria-activedescendant', row.id)
    row.setAttribute('aria-selected', true)
    if (scroll) row.scrollIntoView({ block: 'nearest' })
  }
  function add(title, run, ...parts) {
    const row = button(null, title, async () => {
      if (!panel.node.open) return
      panel.close()
      const ok = await run()
      if (ok === false || document.querySelector('dialog[open]')) return
      const stage = document.getElementById('stage')
      if (!stage?.querySelector('.reader')) return
      const target = stage.querySelector('.current') || stage.querySelector('.line-hit') || stage
      target.tabIndex = -1
      target.focus({ preventScroll: true })
    }, 'result')
    const index = rows.length
    attrs(row, { role: 'option', id: 'suggestion-' + index, tabindex: -1 })
    row.addEventListener('pointermove', () => choose(index))
    row.append(...parts)
    rows.push(row)
    list.append(row)
  }
  function commands(query) {
    list.append(el('strong', 'result-label', '快捷命令'))
    const entries = [
      ['newFile', '新建文档', () => fileDialog(ctx, 'create')],
      ['mount', '挂载外部文件夹', () => fileDialog(ctx, 'mount')],
      ['auto', '切换主题', () => {
        const values = ['auto', 'light', 'dark']
        return ctx.prefs({ theme: values[(values.indexOf(ctx.state().workspace.preferences.theme) + 1) % 3] })
      }],
      ['refresh', '刷新工作区', ctx.refresh],
    ]
    if (ctx.state().activeDoc) entries.push(
      ['book', '切换阅读', () => ctx.mode('read'), '⌘1'],
      ['split', '切换分屏', () => ctx.mode('split'), '⌘2'],
      ['code', '切换源码', () => ctx.mode('edit'), '⌘3'],
      ['history', '打开历史版本', ctx.history])
    for (const [glyph, label, run, key] of entries)
      if (label.includes(query)) add(label, run, icon(glyph), el('span', '', label), el('kbd', '', key || ''))
  }
  async function lookup(query, signal) {
    try {
      const data = await ctx.api.search(query, { signal })
      if (signal.aborted) return
      clear(list)
      for (const result of data.results) {
        const open = hit => ctx.open(result.docId, { query, number: hit?.lineNumber, raw: hit?.line })
        list.append(el('div', 'result-label', badge(result),
          el('span', '', result.rootName, ' / ', highlightText(result.relPath, query))))
        if (result.filenameMatch) add(result.relPath, () => open(), icon('file'), el('span', '', highlightText(result.name, query)))
        for (const hit of result.matches) {
          add('第 ' + hit.lineNumber + ' 行', () => open(hit),
            el('small', '', 'L' + hit.lineNumber), el('span', '', highlightText(hit.line, query)))
        }
      }
      if (data.truncated) list.append(el('p', 'hint', '仅显示部分结果，请缩小搜索范围'))
      finish()
    } catch (error) {
      if (!signal.aborted) clear(list, el('p', 'form-error', error.message))
    }
  }
  function finish() {
    if (!rows.length) clear(list, el('p', 'empty', '没有匹配结果'))
    choose(0)
  }
  function reset() {
    clearTimeout(timer)
    request?.abort()
  }
  function update() {
    reset()
    selected = -1
    rows = []
    clear(list)
    search.removeAttribute('aria-activedescendant')
    const query = search.value.trim()
    if (!query || query.startsWith('>')) {
      commands(query.slice(1).trim())
      finish()
    } else {
      list.append(el('p', 'empty', '正在搜索…'))
      request = new AbortController()
      timer = setTimeout(() => lookup(query, request.signal), 160)
    }
  }
  search.addEventListener('input', update)
  search.addEventListener('keydown', event => {
    if (event.isComposing) return
    if (event.key === 'Escape') { event.preventDefault(); panel.close() }
    if (event.key === 'Enter') {
      // Closing the dialog restores focus to its launcher before keydown finishes.
      event.preventDefault()
      rows[selected]?.click()
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault()
      choose(selected + (event.key === 'ArrowUp' ? -1 : 1), true)
    }
  })
  panel.node.addEventListener('close', reset)
  panel.show(search)
  update()
}
