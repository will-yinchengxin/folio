import { attrs, badge, button, clear, el, highlightText, input, report, segmented } from './dom.js'
import { canMoveTo, fileDialog, moveDialog, moveItem, removeFile, removeFolder } from './dialogs.js'
import { icon } from './icons.js'

const themes = [['auto', '自动', 'auto'], ['light', '浅色', 'sun'], ['dark', '深色', 'moon']]
const filters = [['all', '全部', 'stack'], ['starred', '收藏', 'star'], ['recent', '最近', 'time']]

export function sidebar(ctx) {
  const { state, actions } = ctx
  const target = document.getElementById('sidebar')
  const filter = input('筛选文件', 'search')
  const tabs = el('div', 'nav-tabs')
  const tree = el('nav', 'tree')
  const footer = el('div', 'sidebar-foot')
  const collapsed = new Set()
  let menu
  function closeMenu() {
    menu?.remove()
    menu = null
  }
  document.addEventListener('pointerdown', event => {
    if (menu && !menu.parentElement.contains(event.target)) closeMenu()
  })
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && menu) {
      event.stopImmediatePropagation()
      closeMenu()
    }
  })
  function popup(parent, items) {
    const same = menu?.parentElement === parent
    closeMenu()
    if (same) return
    menu = el('div', 'pop', items)
    menu.addEventListener('click', event => {
      if (event.target.closest('button')) closeMenu()
    })
    parent.append(menu)
    const bounds = tree.getBoundingClientRect()
    const rect = menu.getBoundingClientRect()
    if (rect.bottom > bounds.bottom && parent.getBoundingClientRect().top - bounds.top >= rect.height)
      menu.classList.add('above')
    menu.querySelector('button')?.focus()
  }
  filter.addEventListener('input', () => actions.setTreeQuery(filter.value))
  target.append(
    el('div', 'brand', icon('logo', 33), el('strong', '', 'Folio'), el('span', '', '· 纸间'),
      button('sidebar', '收起侧栏 ⌘B', ctx.toggleLeft)),
    button('search', '全局搜索 ⌘K', ctx.palette, 'global-search', '搜索知识库'),
    tabs, el('div', 'filter', icon('filter', 15), filter), tree, footer)
  target.querySelector('.global-search').append(el('kbd', '', '⌘ K'))

  let dragging, highlighted
  function highlight(row) {
    if (highlighted === row) return
    highlighted?.classList.remove('drop-target')
    highlighted = row
    row?.classList.add('drop-target')
  }
  function endDrag() {
    highlight(null)
    dragging?.row.classList.remove('is-dragging')
    dragging = null
  }
  function dragSource(row, item) {
    row.draggable = true
    row.addEventListener('dragstart', event => {
      closeMenu()
      dragging = { row, item }
      row.classList.add('is-dragging')
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('application/x-folio-tree', 'move')
    })
    row.addEventListener('dragend', endDrag)
  }
  function dropTarget(row, root, path) {
    row.addEventListener('dragover', event => {
      if (!canMoveTo(dragging?.item, root, path)) return highlight(null)
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
      highlight(row)
    })
    row.addEventListener('dragleave', event => {
      if (highlighted === row && !row.contains(event.relatedTarget)) highlight(null)
    })
    row.addEventListener('drop', event => {
      const item = dragging?.item
      endDrag()
      if (!canMoveTo(item, root, path)) return
      event.preventDefault()
      moveItem(ctx, item, path).catch(report)
    })
  }

  function moreButton(row, items) {
    const more = () => popup(row, items())
    row.append(button('more', '更多操作', more, 'more reveal'))
    row.addEventListener('contextmenu', event => { event.preventDefault(); more() })
  }
  const moveButton = item => button('folder', '移动到…', () => moveDialog(ctx, item), '', '移动到…')

  function fileRow(item, root, flat) {
    const { workspace, activeDocId, treeQuery, dirty } = state()
    const active = item.docId === activeDocId
    const starred = workspace.starredDocs.includes(item.docId)
    const draft = active ? dirty : actions.hasDraft(item.docId)
    const row = el('div', 'file-row' + (active ? ' active' : ''))
    const open = button(null, item.relPath, () => ctx.open(item.docId), 'file-link')
    if (active) open.setAttribute('aria-current', 'page')
    const type = { markdown: 'markdown', code: 'code' }[item.kind] || 'file'
    open.append(icon(type), el('span', 'filename', highlightText(item.name, treeQuery),
      flat && el('small', '', root.name + ' / ' + item.relPath)),
      draft && attrs(el('i', 'draft-dot'), { title: '未保存草稿' }) || '',
      starred ? el('span', 'starred', icon('star', 13)) : '', badge(item))
    row.append(open)
    if (root.exists && !root.readOnly) dragSource(row, item)
    moreButton(row, () => {
      const label = starred ? '取消收藏' : '收藏文档'
      return [
        button('star', label, () => actions.toggleStarDoc(item.docId), '', label),
        ...root.readOnly ? [] : [
          button('edit', '重命名', () => fileDialog(ctx, 'rename', item), '', '重命名'),
          moveButton(item),
          button('trash', '移入回收站', () => removeFile(ctx, item), 'danger', '移入回收站'),
        ],
      ]
    })
    return row
  }

  function branch(node, root) {
    const isRoot = node.type === 'root'
    const key = root.id + ':' + (node.relPath || '')
    const open = !collapsed.has(key)
    const toggle = button(null, node.name, () => {
      if (open) collapsed.add(key)
      else collapsed.delete(key)
      drawTree()
    }, 'branch-toggle')
    toggle.setAttribute('aria-expanded', open)
    toggle.append(icon(open ? 'down' : 'right', 14))
    if (!isRoot) toggle.append(icon(open ? 'open' : 'folder', 16))
    toggle.append(el('span', 'filename', node.name))
    if (root.readOnly) toggle.append(icon('lock', 13))
    const head = el('div', 'branch-head', toggle)
    if (root.exists && !root.readOnly) {
      dropTarget(head, root, node.relPath || '')
      if (isRoot) head.append(el('div', 'root-tools',
        button('newFile', '新建文档', () => fileDialog(ctx, 'create', node)),
        button('folderPlus', '新建文件夹', () => fileDialog(ctx, 'folder', node))))
      else {
        dragSource(head, node)
        moreButton(head, () => [
          button('newFile', '在此新建文档', () => fileDialog(ctx, 'create', node), '', '在此新建文档'),
          button('folderPlus', '新建子目录', () => fileDialog(ctx, 'folder', node), '', '新建子目录'),
          button('edit', '重命名', () => fileDialog(ctx, 'rename', node), '', '重命名'),
          moveButton(node),
          button('trash', '删除目录', () => removeFolder(ctx, node), 'danger', '删除目录'),
        ])
      }
    }
    if (isRoot && !node.builtin) head.append(button('eject', '卸载', () => removeFile(ctx, node)))
    const container = el('div', isRoot ? 'tree-root' : 'folder', head)
    if (open) {
      const children = el('div', 'children')
      for (const item of node.children)
        children.append(item.type === 'file' ? fileRow(item, root) : branch(item, root))
      if (!node.children.length) children.append(el('p', 'hint', root.exists ? '空文件夹' : '目录离线，请检查路径后刷新'))
      if (node.truncated) children.append(el('p', 'hint', '仅显示部分文件'))
      container.append(children)
    }
    return container
  }

  function drawTree() {
    endDrag()
    closeMenu()
    const { tree: roots, treeQuery, navFilter, workspace } = state()
    const query = treeQuery.trim().toLowerCase()
    filter.value = treeQuery
    clear(tabs, segmented(filters, navFilter, actions.setNavFilter, '智能视图'))
    if (!query && navFilter === 'all') return clear(tree, ...roots.map(root => branch(root, root)))
    const files = new Map()
    function visit(node, root) {
      if (node.type !== 'file') return node.children.forEach(child => visit(child, root))
      if (node.relPath.toLowerCase().includes(query)) files.set(node.docId, [node, root])
    }
    roots.forEach(root => visit(root, root))
    const ids = navFilter === 'all' ? [...files.keys()] :
      navFilter === 'recent' ? workspace.recentDocs : workspace.starredDocs
    const rows = ids.filter(id => files.has(id)).map(id => fileRow(...files.get(id), true))
    if (!rows.length) rows.push(el('p', 'empty', query ? '没有匹配的文件' :
      navFilter === 'starred' ? '点击文档旁的星标即可收藏' : '还没有最近打开的文档'))
    clear(tree, ...rows)
  }

  function revealFolder(rootId, path) {
    collapsed.delete(rootId + ':')
    let current = ''
    for (const part of path.split('/')) {
      current += (current ? '/' : '') + part
      collapsed.delete(rootId + ':' + current)
    }
    drawTree()
  }
  ctx.revealFolder = revealFolder
  function drawFoot() {
    closeMenu()
    const prefs = state().workspace.preferences
    const settings = button('settings', '阅读设置', () => popup(footer, [
      el('strong', '', '阅读设置'), el('small', '', '正文字号'),
      segmented([['sm', '小'], ['md', '中'], ['lg', '大']], prefs.fontSize,
        fontSize => ctx.prefs({ fontSize }), '正文字号'),
      el('small', '', '版心宽度'),
      segmented([['comfortable', '舒适'], ['wide', '宽屏']], prefs.contentWidth,
        contentWidth => ctx.prefs({ contentWidth }), '版心宽度'),
    ]))
    const theme = themes.find(item => item[0] === prefs.theme) || themes[0]
    clear(footer,
      button('mount', '挂载外部文件夹', () => fileDialog(ctx, 'mount'), 'mount', '挂载外部文件夹'),
      el('div', 'side-controls',
        button(theme[2], '切换主题', () => popup(footer, themes.map(([id, label, glyph]) =>
          button(glyph, label, () => ctx.prefs({ theme: id }), id === theme[0] ? 'selected' : '', label))),
        'theme', theme[0] === 'auto' ? '跟随系统' : theme[1]), settings, button('refresh', '刷新工作区', ctx.refresh)))
  }
  return (next, prev = {}) => {
    if (next.activeDocId !== prev.activeDocId && next.activeDoc)
      revealFolder(next.activeDoc.rootId, next.activeDoc.relPath.split('/').slice(0, -1).join('/'))
    else if (['tree', 'navFilter', 'treeQuery', 'dirty', 'activeDocId'].some(k => next[k] !== prev[k]) ||
      next.workspace.starredDocs !== prev.workspace?.starredDocs ||
      next.workspace.recentDocs !== prev.workspace?.recentDocs) drawTree()
    if (next.workspace.preferences !== prev.workspace?.preferences) drawFoot()
  }
}
