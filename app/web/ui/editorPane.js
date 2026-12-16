import { appendToSection, insertSection, replaceRange } from '../parsers/textOps.js'
import { attrs, button, clear, copyButton, el, input, toast } from './dom.js'
import { modal } from './dialogs.js'
import { renderDocument } from './documentView.js'
import { icon } from './icons.js'

function sourceField(value, readOnly = false) {
  const field = attrs(el('textarea', 'source'), { 'aria-label': '源码编辑器', spellcheck: false, autocapitalize: 'off' })
  field.readOnly = readOnly
  field.value = value
  field.addEventListener('keydown', event => {
    if (readOnly || event.key !== 'Tab' || event.shiftKey || event.isComposing) return
    event.preventDefault()
    field.setRangeText('  ', field.selectionStart, field.selectionEnd, 'end')
    field.dispatchEvent(new Event('input'))
  })
  return field
}

export function editorPane(ctx, doc, mode) {
  const source = sourceField(doc.text, doc.readOnly)
  const preview = el('div', 'preview scroller')
  // Setting textarea.value moves the caret to the end, even before focus.
  source.setSelectionRange(0, 0)
  const position = el('span')
  const stats = el('span')
  const save = button('check', '保存 ⌘S', () => ctx.save(), 'primary', '保存')
  const discard = button('trash', '放弃草稿', ctx.discard, 'danger')
  const toolbar = el('div', 'editor-tools')
  const inserts = [
    ['heading', '插入标题', '## ', '标题', ''],
    ['code', '插入代码块', '```\n', '', '\n```'],
    ['rule', '插入分隔线', '---\n', '', ''],
    ['task', '插入任务项', '- [ ] ', '任务', ''],
  ]
  if (!doc.readOnly) for (const [glyph, label, prefix, fallback, suffix] of inserts) {
    toolbar.append(button(glyph, label, () => {
      const { selectionStart: start, selectionEnd: end, value } = source
      const before = (start && value[start - 1] !== '\n' ? '\n' : '') + prefix
      const inner = value.slice(start, end) || fallback
      const after = suffix + (end < value.length && value[end] !== '\n' ? '\n' : '')
      source.setRangeText(before + inner + after)
      source.focus()
      source.setSelectionRange(start + before.length, start + before.length + inner.length)
      source.dispatchEvent(new Event('input'))
    }))
  }
  toolbar.append(el('span', 'spacer'))
  if (!doc.readOnly) toolbar.append(button('diff', '对比当前改动', ctx.diff, 'compare', '对比'), discard, save)
  else toolbar.append(el('span', 'muted', '只读'))
  const column = el('div', 'source-column', toolbar, source, el('footer', 'position', position, stats))
  const root = el('div', 'editor ' + mode, column, mode === 'split' && preview)
  const stage = document.getElementById('stage')
  // Fractional scroll or a stale outline index can trigger a synchronous
  // heading jump after mount. Keep the reader's top position before paint.
  if (stage?.scrollTop <= 1 && stage.querySelector('.reader')) {
    queueMicrotask(() => {
      if (!root.isConnected) return
      source.setSelectionRange(0, 0)
      source.scrollTop = preview.scrollTop = 0
      cursor()
    })
  }
  function cursor() {
    const prefix = source.value.slice(0, source.selectionStart)
    position.textContent = '行 ' + prefix.split('\n').length + '　列 ' + (prefix.length - prefix.lastIndexOf('\n'))
    if (mode === 'edit') ctx.spy()
  }
  for (const event of ['selectionchange', 'click', 'keyup', 'select']) source.addEventListener(event, cursor)
  source.addEventListener('input', () => {
    ctx.actions.setEditorText(source.value)
    cursor()
  })
  let timer, rendered
  function draw() {
    clearTimeout(timer)
    const { parsedDoc, editorText } = ctx.state()
    if (mode !== 'split' || rendered === parsedDoc || !root.isConnected) return
    rendered = parsedDoc
    const top = preview.scrollTop
    clear(preview, renderDocument({ ...doc, text: editorText }, parsedDoc, { api: ctx.api }))
    preview.scrollTop = top
    ctx.spy()
  }
  function update(next, immediate = false) {
    if (source.value !== next.editorText) source.value = next.editorText
    source.readOnly = doc.readOnly || next.loadingDoc
    stats.textContent = next.parsedDoc.stats.words + ' 字'
    discard.disabled = save.disabled = !next.dirty || next.busy || next.loadingDoc
    if (immediate) { cursor(); draw() }
    else if (rendered !== next.parsedDoc && mode === 'split') {
      clearTimeout(timer)
      timer = setTimeout(draw, 140)
    }
  }
  return { root, update, source, preview, draw }
}

export function conflictPanel(ctx, state) {
  if (!state.activeDoc) return null
  if (state.externalChanged) return el('div', 'conflict', icon('warning'),
    el('span', '', state.dirty ? '磁盘版本已改变，草稿已保留' : '文件已在外部修改或移除'),
    button('diff', '对比磁盘版本', ctx.diff, '', '查看对比'),
    copyButton(state.editorText, state.dirty ? '复制草稿' : '复制当前内容', true),
    button('refresh', '重载最新版', ctx.discard, '', '重载最新版'))
  if (state.dirty && state.viewMode === 'read') return el('div', 'conflict draft', icon('edit'),
    el('span', '', '正在阅读未保存的草稿'),
    button('code', '继续编辑', () => ctx.mode('edit'), '', '继续编辑'),
    button('trash', '放弃草稿', ctx.discard), button('check', '保存 ⌘S', () => ctx.save(), '', '保存'))
  return null
}

export function quickEditor(ctx, kind, section) {
  const before = ctx.state()
  const { activeDoc: doc, editorText: original } = before
  const create = kind === 'new'
  const title = { edit: '编辑章节', append: '追加内容', new: '新建章节' }[kind]
  const dialog = modal(title, 'quick')
  const heading = input('章节标题')
  const body = sourceField(kind === 'edit' ? section.raw : '')
  const preview = el('div', 'preview scroller')
  const message = el('div', 'hint')
  const warning = el('div', 'form-error')
  const save = button('check', '保存章节 ⌘S', submit, 'primary', '保存章节')
  body.placeholder = kind === 'append' ? '追加到本章末尾…' : '输入正文…'
  preview.hidden = true
  const toggle = button('book', '切换预览', () => {
    preview.hidden = !preview.hidden
    body.hidden = !preview.hidden
    toggle.querySelector('span').textContent = preview.hidden ? '预览' : '编辑'
    if (preview.hidden) body.focus()
    else showPreview()
  }, 'secondary', '预览')
  dialog.body.append(create ? heading : el('strong', 'truncate', section.title), warning, body, preview, message)
  dialog.foot.append(toggle, el('span', 'spacer'),
    button('back', '撤销本次编辑', () => {
      ctx.actions.setEditorText(original)
      dialog.close()
    }, 'secondary', '撤销本次编辑'), save)
  function showPreview() {
    const text = create ? insertSection('', heading.value || '未命名', body.value) : body.value
    const parsed = ctx.registry.get(doc.kind).parse(text, doc)
    clear(preview, renderDocument({ ...doc, text }, parsed, { api: ctx.api, prefix: 'quick-' }))
  }
  function change() {
    const value = body.value
    let next
    if (create) next = insertSection(original, heading.value.trim() || '未命名', value)
    else if (kind === 'append') next = appendToSection(original, section, value)
    else next = replaceRange(original, section.start, section.end,
      value + (section.end < original.length && value && !value.endsWith('\n') ? '\n' : ''))
    if (create && !heading.value && !value) next = original
    ctx.actions.setEditorText(next)
    save.disabled = (create && !heading.value.trim()) || next === original
    message.textContent = '关闭后保留草稿，保存时写入整篇文档'
    if (!preview.hidden) showPreview()
  }
  async function submit() {
    if (save.disabled || dialog.node.inert) return
    if (ctx.state().externalChanged) { dialog.close(); return ctx.diff() }
    dialog.lock(true)
    try {
      if (await ctx.save()) {
        await ctx.rememberSections(before, { edited: section?.index ?? before.parsedDoc.outline.length })
        dialog.close()
        const { parsedDoc } = ctx.state()
        const focus = create ? parsedDoc.outline.at(-1) : parsedDoc.outline[section.index]
        if (focus) ctx.jump(focus)
      } else if (ctx.state().externalChanged) toast('请先对比磁盘版本')
    } finally { dialog.lock(false) }
  }
  save.disabled = true
  const sync = state => {
    warning.textContent = state.externalChanged ? '磁盘文件已改变。保存前请对比版本。' : ''
    save.querySelector('span').textContent = state.externalChanged ? '对比版本' : '保存章节'
  }
  sync(ctx.state())
  const unsubscribe = ctx.subscribe(sync)
  dialog.node.addEventListener('close', unsubscribe)
  dialog.node.addEventListener('keydown', event => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault()
      save.click()
    }
  })
  body.addEventListener('input', change)
  heading.addEventListener('input', change)
  dialog.show(create ? heading : body)
}
