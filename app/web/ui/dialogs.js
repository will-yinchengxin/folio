import { attrs, button, clear, el, input, toast } from './dom.js'
import { icon } from './icons.js'

export function modal(title, className = '') {
  const node = attrs(el('dialog', className), { 'aria-label': title })
  const body = el('div', 'modal-body')
  const foot = el('footer', 'modal-foot')
  const close = () => node.close()
  node.append(el('header', 'modal-head', el('h2', '', title), button('close', '关闭', close)), body, foot)
  const lock = busy => {
    node.toggleAttribute('data-busy', busy)
    node.inert = busy
  }
  node.addEventListener('cancel', e => { if (node.inert) e.preventDefault() })
  node.addEventListener('click', event => {
    if (event.target !== node) return
    const rect = node.getBoundingClientRect()
    if (event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom) close()
  })
  node.addEventListener('close', () => {
    const box = node.querySelector('#toast')
    if (box) document.body.append(box)
    node.remove()
  })
  function show(focus) {
    document.body.append(node)
    node.showModal()
    focus?.focus()
  }
  return { node, body, foot, show, close, lock }
}

export function confirmAction(title, message, label, { danger = false, preview } = {}) {
  const dialog = modal(title, 'confirmation')
  dialog.body.append(el('p', '', message))
  if (preview != null) dialog.body.append(el('pre', 'excerpt', preview))
  return new Promise(resolve => {
    const cancel = button(null, '取消', dialog.close, 'secondary', '取消')
    const accept = button(null, label, () => dialog.node.close('yes'), danger ? 'destructive' : 'primary', label)
    dialog.foot.append(cancel, accept)
    dialog.node.addEventListener('close', () => resolve(dialog.node.returnValue === 'yes'))
    dialog.show(danger ? cancel : accept)
  })
}

function field(label, control) {
  return el('label', 'field', el('span', '', label), control)
}

function choices(entries, value) {
  const select = el('select')
  for (const [key, label] of entries) select.append(attrs(el('option', '', label), { value: key }))
  if (value != null && entries.some(([key]) => key === value)) select.value = value
  return select
}

export function canMoveTo(item, root, path) {
  if (!item || root.readOnly || !root.exists || item.rootId !== root.id) return false
  const parent = item.relPath.split('/').slice(0, -1).join('/')
  if (parent === path) return false
  return item.type !== 'folder' || (path !== item.relPath && !path.startsWith(item.relPath + '/'))
}

function folderChoices(root, value, moving) {
  const items = [['', '根目录（顶层）']]
  function visit(node) {
    for (const child of node.children) if (child.type === 'folder') {
      const indent = '　'.repeat(child.relPath.split('/').length)
      items.push([child.relPath, indent + child.relPath])
      visit(child)
    }
  }
  visit(root)
  const valid = moving ? items.filter(([path]) => canMoveTo(moving, root, path)) : items
  return valid.length ? choices(valid, value ?? valid[0][0]) : null
}

export async function moveItem(ctx, item, target) {
  const root = ctx.state().tree.find(node => node.id === item.rootId)
  if (!root || !canMoveTo(item, root, target)) throw new Error('请选择同一知识库中的其他目录')
  const result = item.type === 'folder'
    ? await ctx.actions.moveFolder(item.rootId, item.relPath, target)
    : await ctx.actions.moveDoc(item.docId, target)
  ctx.actions.setNavFilter('all')
  ctx.actions.setTreeQuery('')
  ctx.revealFolder(item.rootId, target)
  toast(result.warning || '已移动至 ' + (target || '根目录（顶层）'))
}

export function moveDialog(ctx, item) {
  const root = ctx.state().tree.find(node => node.id === item.rootId)
  const select = root && folderChoices(root, null, item)
  if (!select) return toast('没有可移动到的其他目录')
  const dialog = modal(item.type === 'folder' ? '移动目录' : '移动文档', 'file-dialog')
  const error = el('div', 'form-error')
  dialog.body.append(el('p', 'item-path', root.name + ' / ' + item.relPath), field('移动到', select), error)
  dialog.foot.append(button(null, '取消', dialog.close, 'secondary', '取消'),
    button(null, '移动', async () => {
      if (dialog.node.inert) return
      dialog.lock(true)
      try {
        await moveItem(ctx, item, select.value)
        dialog.close()
      } catch (e) { error.textContent = e.message }
      finally { dialog.lock(false) }
    }, 'primary', '移动'))
  dialog.show(select)
}

export async function removeFolder(ctx, item) {
  const { rootId, relPath } = item
  const { documents, files, folders } = await ctx.api.inspectFolder(rootId, relPath)
  const summary = files || folders
    ? '包含 ' + documents + ' 个文档、' + folders + ' 个子目录、' + (files - documents) + ' 个其他文件'
    : '当前为空目录'
  const root = ctx.state().tree.find(node => node.id === rootId)
  const message = '「' + root.name + ' / ' + relPath + '」' + summary +
    '。整个目录将移入回收站 backups/trash/，可随时手动恢复。未保存的浏览器草稿会一并清除，无法从回收站恢复。'
  if (!await confirmAction('删除目录到回收站', message, '移入回收站', { danger: true })) return
  const result = await ctx.actions.deleteFolder(rootId, relPath)
  toast(result.warning || '已移入回收站，共 ' + result.removedCount.files + ' 个文件、' +
    result.removedCount.folders + ' 个子目录')
}

export function fileDialog(ctx, kind, target = {}) {
  const { api, actions, state } = ctx
  const { tree, docTypes, activeDoc } = state()
  const titles = { create: '新建文档', folder: '新建文件夹', rename: '重命名文档', mount: '挂载外部文件夹' }
  const renameFolder = kind === 'rename' && target.type === 'folder'
  const title = renameFolder ? '重命名目录' : titles[kind]
  const dialog = modal(title, 'file-dialog')
  const { body, foot, node } = dialog
  const name = input(kind === 'mount' ? '留空时使用文件夹名称' : '输入名称')
  const path = input('~/Documents/notes')
  const readOnly = input('以只读方式挂载', 'checkbox')
  const extensions = docTypes.flatMap(type => type.extensions.map(ext => [ext, type.label + '  ' + ext]))
  const format = choices(extensions, '.md')
  const writable = tree.filter(root => root.exists && !root.readOnly)
  const rootSelect = choices(writable.map(r => [r.id, r.name]), target.rootId || activeDoc?.rootId)
  let folder
  if (kind === 'mount') {
    body.append(field('本机文件夹路径', path), field('显示名称（可选）', name),
      el('label', 'check-row', readOnly, '以只读方式挂载'))
  } else if (kind === 'rename') {
    name.value = target.name
    body.append(field(renameFolder ? '新目录名' : '新名称（含扩展名）', name))
  } else {
    if (!writable.length) return toast('没有在线的可写目录')
    const parent = el('div')
    const update = value => {
      folder = folderChoices(writable.find(r => r.id === rootSelect.value), value)
      clear(parent, field('子目录', folder))
    }
    rootSelect.addEventListener('change', () => update(''))
    update(target.relPath || '')
    body.append(field('知识库', rootSelect), parent, field('名称', name))
    if (kind === 'create') {
      body.append(field('格式模板', format))
      name.addEventListener('input', () => {
        const suffix = extensions.find(([ext]) => name.value.toLowerCase().endsWith(ext))
        if (suffix) format.value = suffix[0]
      })
    }
  }
  const error = el('div', 'form-error')
  const label = { create: '创建', folder: '创建', rename: '重命名', mount: '挂载' }[kind]
  const submit = button(null, label, apply, 'primary', label)
  body.append(error)
  foot.append(button(null, '取消', dialog.close, 'secondary', '取消'), submit)
  node.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing && e.target.tagName === 'INPUT') {
      e.preventDefault()
      submit.click()
    }
  })
  dialog.show(kind === 'mount' ? path : name)
  if (kind === 'rename') name.setSelectionRange(0, target.name.length - (target.ext?.length ?? 0))
  async function apply() {
    if (node.inert) return
    const value = name.value.trim()
    if (kind === 'mount' ? !path.value.trim() : !value) {
      error.textContent = kind === 'mount' ? '请输入本机文件夹路径' : '请输入名称'
      return
    }
    dialog.lock(true)
    try {
      let result
      const rootId = rootSelect.value
      if (kind === 'mount') {
        result = await api.addRoot({ name: value || undefined, path: path.value.trim(), readOnly: readOnly.checked })
      } else if (renameFolder) {
        result = await actions.renameFolder(target.rootId, target.relPath, value)
        dialog.close()
        ctx.revealFolder(target.rootId, result.folderPath)
        return toast(result.warning || '目录已重命名')
      } else if (kind === 'rename') {
        if (actions.hasDraft(target.docId)) throw new Error('请先保存或放弃该文档的草稿')
        await actions.flushPreferences()
        const newName = value.includes('.') ? value : value + target.ext
        result = await api.renameDoc({ docId: target.docId, newName })
      } else if (kind === 'folder') {
        result = await api.createFolder({ rootId, name: value, parentPath: folder.value })
      } else {
        const ext = format.value
        const suffix = extensions.find(([s]) => value.toLowerCase().endsWith(s))
        const stem = suffix ? value.slice(0, -suffix[0].length) : value
        if (!stem) throw new Error('请输入文档名称')
        const content = ['.md', '.markdown', '.mdx'].includes(ext) ? '# ' + stem + '\n\n'
          : ext === '.json' ? '{}\n' : ext === '.txt' ? '# ' + stem + '\n' : undefined
        result = await api.createDoc({ rootId, name: stem + ext, folderPath: folder.value, content })
      }
      actions.replaceTree(result)
      actions.setNavFilter('all')
      actions.setTreeQuery('')
      dialog.close()
      if (kind === 'rename') await actions.bootstrap()
      if (kind === 'create') {
        if (await ctx.open(result.doc.docId)) ctx.mode('edit')
      } else if (kind === 'folder') ctx.revealFolder(rootId, result.folderPath)
      toast(title + '成功')
    } catch (e) { error.textContent = e.message }
    finally { dialog.lock(false) }
  }
}

export async function removeFile(ctx, item) {
  const { actions, api, state } = ctx
  const root = item.type === 'root'
  if (!root && actions.hasDraft(item.docId)) return toast('请先保存或放弃该文档的草稿')
  const doc = root ? null : state().activeDocId === item.docId ? state().activeDoc : (await api.readDoc(item.docId)).doc
  if (!await confirmAction(root ? '卸载文件夹' : '删除文档',
    root ? '卸载「' + item.name + '」后，' + item.fileCount + ' 篇文档将从工作区移除。本机文件和浏览器草稿会保留。'
      : '「' + doc.rootName + ' / ' + doc.relPath + '」将移入回收站备份，可从 backups/trash 找回。',
    root ? '卸载' : '移入回收站', { danger: true })) return
  const result = root ? await api.removeRoot(item.id)
    : await api.deleteDoc({ docId: doc.docId, version: doc.version })
  const current = state().activeDoc
  const close = current && (root ? current.rootId === item.id : current.docId === item.docId)
  if (close) actions.closeDoc()
  actions.replaceTree(result)
  if (!root) await actions.updatePrefs({
    recentDocs: state().workspace.recentDocs.filter(id => id !== doc.docId),
    starredDocs: state().workspace.starredDocs.filter(id => id !== doc.docId),
  })
  if (close) await actions.bootstrap()
  toast(root ? '已卸载文件夹' : '已移入回收站')
}

export function renderDiff(diff, to = '草稿') {
  const view = el('div', 'diff-view',
    el('div', 'diff-stats', icon('diff'), '磁盘版本 → ' + to,
      el('b', 'addition', '+' + diff.added), el('b', 'deletion', '−' + diff.removed)))
  if (!diff.hasChanges) view.append(el('p', 'empty', '与磁盘版本相同'))
  for (const hunk of diff.hunks) {
    view.append(el('div', 'hunk', hunk.header))
    for (const line of hunk.lines) view.append(el('div', 'diff-line ' + line.type,
      el('span', '', line.oldLine ?? ''), el('span', '', line.newLine ?? ''),
      el('span', '', { add: '+', del: '−', context: ' ' }[line.type]), el('code', '', line.text)))
  }
  return view
}

export async function draftDiff(ctx) {
  const { activeDoc, editorText, dirty, externalChanged } = ctx.state()
  const dialog = modal(externalChanged ? '解决外部变更' : '对比当前改动', 'diff-modal')
  dialog.body.append(el('p', 'empty', '正在对比…'))
  dialog.show()
  try {
    const { diff, version } = await ctx.api.diffText({ docId: activeDoc.docId, draftText: editorText })
    if (!dialog.node.open) return
    clear(dialog.body, renderDiff(diff))
    if (externalChanged || version !== activeDoc.version) {
      dialog.foot.append(button('refresh', '重载最新版', async () => {
        if (await ctx.discard()) dialog.close()
      }, 'secondary', '重载最新版'))
      if (dirty && !activeDoc.readOnly) dialog.foot.append(button('check', '保存我的草稿', async () => {
        if (!await confirmAction('用草稿替换磁盘版本', '已对比的磁盘版本会自动备份。若磁盘再次变化，将中止保存。', '确认保存')) return
        if (ctx.state().activeDoc !== activeDoc || ctx.state().editorText !== editorText)
          return toast('草稿已改变，请重新对比')
        dialog.lock(true)
        try { if (await ctx.save(version)) dialog.close() }
        finally { dialog.lock(false) }
      }, 'primary', '保存我的草稿'))
    }
  } catch (error) { clear(dialog.body, el('p', 'form-error', error.message)) }
}
