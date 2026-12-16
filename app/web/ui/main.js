import { createApiClient } from '../core/api.js'
import { createDraftStore } from '../core/drafts.js'
import { createStore } from '../core/store.js'
import { defaultRegistry } from '../parsers/registry.js'
import { deleteRange } from '../parsers/textOps.js'
import { button, clear, el, report, segmented, toast } from './dom.js'
import { icon } from './icons.js'
import { sidebar } from './sidebar.js'
import { reader } from './documentView.js'
import { conflictPanel, editorPane, quickEditor } from './editorPane.js'
import { outlinePanel, sectionPreferences } from './outlinePanel.js'
import { commandPalette } from './commandPalette.js'
import { historyModal } from './historyModal.js'
import { confirmAction, draftDiff, fileDialog } from './dialogs.js'

const api = createApiClient()
const store = createStore({ api, drafts: createDraftStore(), parserRegistry: defaultRegistry })
const { getState: state, actions, subscribe } = store
const prefs = preferences => actions.updatePrefs({ preferences })
const shell = document.getElementById('workspace')
const stage = document.getElementById('stage')
const notice = document.getElementById('notice')
const topbar = document.getElementById('topbar')
const compact = matchMedia('(max-width: 919px)')
const medium = matchMedia('(max-width: 1199px)')
const system = matchMedia('(prefers-color-scheme: dark)')
system.addEventListener('change', layout)
let page, editor, spyAnchors, outlineTimer
const ctx = {
  api, state, actions, subscribe, prefs, registry: defaultRegistry, open, mode, save, commit, discard,
  quick, remove, jump, surface, refresh, toggleLeft, toggleRight, rememberSections,
  palette: () => commandPalette(ctx), history: () => historyModal(ctx), diff: () => draftDiff(ctx),
}
const outline = outlinePanel(ctx)
ctx.spy = () => { spyAnchors = null; outline.spy() }
const updateSidebar = sidebar(ctx)

function layout() {
  document.documentElement.classList.toggle('system-dark', system.matches)
  const { preferences } = state().workspace
  const html = document.documentElement.dataset
  html.theme = ['dark', 'light'].includes(preferences.theme) ? preferences.theme : 'auto'
  html.fontSize = preferences.fontSize || 'md'
  html.width = preferences.contentWidth || 'comfortable'
  shell.classList.toggle('hide-left', !!preferences.sidebarClosed)
  shell.classList.toggle('hide-right', preferences.outlineOpen === false)
  const left = shell.dataset.drawer === 'left', right = shell.dataset.drawer === 'right'
  document.getElementById('sidebar').inert = compact.matches ? !left : !!preferences.sidebarClosed || right
  document.getElementById('outline').inert = medium.matches ? !right : preferences.outlineOpen === false
  document.querySelector('main').inert = left || right
  outline.spy()
}

function drawer(side = '') {
  shell.dataset.drawer = side
  layout()
  if (side) document.querySelector(side === 'left' ? '#sidebar button' : '#outline button')?.focus()
}
function toggleLeft() {
  if (compact.matches) drawer(shell.dataset.drawer === 'left' ? '' : 'left')
  else prefs({ sidebarClosed: !state().workspace.preferences.sidebarClosed })
}
function toggleRight() {
  if (medium.matches) drawer(shell.dataset.drawer === 'right' ? '' : 'right')
  else prefs({ outlineOpen: state().workspace.preferences.outlineOpen === false })
}
document.getElementById('scrim').addEventListener('click', () => drawer())
for (const point of [compact, medium]) point.addEventListener('change', () => drawer())

function mode(view) {
  if (!state().activeDoc || state().viewMode === view) return
  const index = outline.activeIndex()
  const section = state().parsedDoc.outline[index]
  const fromTop = !index && (page ? !stage.scrollTop : !editor.source.scrollTop)
  const cursor = editor?.source.selectionStart
  drawer()
  actions.setViewMode(view)
  if (section && !fromTop) {
    jump(section, true)
    if (editor && cursor != null) editor.source.setSelectionRange(cursor, cursor)
  }
}

async function open(docId, hit) {
  drawer()
  if (docId !== state().activeDocId || state().loadingDoc) {
    if (!await actions.openDoc(docId)) return false
  }
  mode('read')
  if (hit?.number) {
    let line = hit.number
    const lines = state().editorText.split('\n')
    if (!lines[line - 1]?.startsWith(hit.raw)) {
      // A draft can add lines before an on-disk search hit.
      let nearest
      lines.forEach((value, i) => {
        if (value.startsWith(hit.raw) && (!nearest || Math.abs(i + 1 - line) < Math.abs(nearest - line)))
          nearest = i + 1
      })
      line = nearest
      if (!line) toast('命中行已改变，已在当前文档中重新查找')
    }
    page.find(hit.query, line)
  }
  else {
    if (page.search.value) page.find('')
    stage.scrollTop = 0
  }
  return true
}

async function refresh() {
  if (!state().ready || !state().activeDoc) return actions.bootstrap()
  actions.replaceTree(await api.getTree())
  await actions.checkExternalChange()
  toast('工作区已刷新')
}

async function discard() {
  const { activeDocId, dirty, busy, loadingDoc } = state()
  if (!activeDocId || busy || loadingDoc) return false
  if (dirty && !await confirmAction('放弃草稿', '将重新读取磁盘文件。未保存的改动会丢失。', '放弃并重载', { danger: true }))
    return false
  return actions.openDoc(activeDocId, { discardDraft: true })
}

async function save(comparedVersion, emptyApproved = false) {
  const { activeDoc, editorText, dirty, busy, loadingDoc, externalChanged } = state()
  if (!activeDoc || busy || loadingDoc || !dirty || activeDoc.readOnly) return false
  if (externalChanged && !comparedVersion) { await ctx.diff(); return false }
  const confirmEmpty = !!activeDoc.text.trim() && !editorText.trim()
  if (confirmEmpty && !emptyApproved && !await confirmAction('清空文档', '保存会清空整篇文档。现有内容将自动备份。',
    '确认清空', { danger: true })) return false
  if (activeDoc !== state().activeDoc || editorText !== state().editorText) return false
  const ok = await actions.saveDoc({ confirmEmpty, comparedVersion })
  if (ok) toast('已保存')
  return ok
}

async function commit(text, emptyApproved = false) {
  if (state().busy || state().loadingDoc) return false
  actions.setEditorText(text)
  return save(undefined, emptyApproved)
}

function quick(kind, section) {
  if (!state().busy && !state().loadingDoc) quickEditor(ctx, kind, section)
}

function rememberSections(previous, change) {
  const { activeDocId: docId, parsedDoc, workspace, dirty } = state()
  if (dirty || docId !== previous.activeDocId) return
  const prefs = workspace.docPrefs[docId] || {}
  const docPrefs = sectionPreferences(prefs, previous.parsedDoc.outline, parsedDoc.outline, change)
  return actions.updatePrefs({ docId, docPrefs })
}

async function remove(range, whole) {
  const before = state()
  const { editorText, activeDoc, dirty } = before
  if (dirty) return toast('请先保存或放弃草稿，再删除内容')
  if (state().externalChanged) return ctx.diff()
  const title = whole ? '删除章节' : '删除此行'
  const next = deleteRange(editorText, range.start, range.end)
  const empty = !next.trim()
  const warning = empty ? '此次删除将清空「' + activeDoc.name + '」，现有内容会自动备份。'
    : '将从「' + activeDoc.name + '」删除以下内容，保存前会自动备份。'
  if (!await confirmAction(title, warning, empty ? '确认清空' : title, { danger: true, preview: range.raw })) return
  if (state().activeDoc !== activeDoc || state().editorText !== editorText) return
  if (await commit(next, empty) && whole) await rememberSections(before, { removed: range.index })
}

function surface() {
  const { viewMode, parsedDoc } = state()
  const source = viewMode === 'edit' ? editor?.source : null
  const scroller = source || editor?.preview || stage
  if (!spyAnchors && parsedDoc && !source) {
    const lines = scroller.querySelectorAll('.numbered-line')
    spyAnchors = parsedDoc.outline.map(s => s.line ? lines[s.line - 1] : document.getElementById(s.id))
  }
  return { scroller, source, anchors: spyAnchors || [] }
}

function jump(section, keepFocus = false) {
  if (!keepFocus) drawer()
  editor?.draw()
  if (page?.search.value) page.find('')
  const { anchors, scroller } = surface()
  if (editor) {
    const field = editor.source
    field.setSelectionRange(section.start, section.start)
    if (!keepFocus && state().viewMode === 'edit') field.focus()
    // A temporary, identically wrapped prefix gives the cursor's vertical position.
    const mirror = field.cloneNode()
    mirror.classList.add('measure')
    mirror.value = field.value.slice(0, section.start)
    field.after(mirror)
    field.scrollTop = Math.max(0, mirror.scrollHeight - 72)
    mirror.remove()
  }
  const target = anchors[section.index]
  if (target?.isConnected) {
    scroller.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - (page ? 82 : 25)
    target.classList.remove('flash')
    requestAnimationFrame(() => target.classList.add('flash'))
  }
  outline.activate(section.index)
}

function header({ activeDoc: doc, workspace, dirty, viewMode, busy, externalChanged, loadingDoc, syncState }) {
  const left = button('sidebar', '展开侧栏 ⌘B', toggleLeft, 'show-left')
  const right = button('panel', '切换大纲 ⌘\\', toggleRight, 'show-right')
  const search = button('search', '全局搜索 ⌘K', ctx.palette, 'small-search')
  if (!doc) return clear(topbar, left, search, el('span', 'spacer'), right)
  const starred = workspace.starredDocs.includes(doc.docId)
  const crumb = el('div', 'crumb', icon('folder', 16),
    el('span', 'truncate', [doc.rootName, ...doc.relPath.split('/').slice(0, -1)].join(' / ')),
    icon('right', 13), el('strong', 'truncate', doc.name))
  crumb.title = doc.rootName + ' / ' + doc.relPath
  const modes = segmented([['read', '阅读', 'book', '阅读 ⌘1'], ['split', '分屏', 'split', '分屏 ⌘2'],
    ['edit', '源码', 'code', '源码 ⌘3']], viewMode, mode, '文档视图')
  const failed = syncState === 'error'
  const label = loadingDoc ? '读取中' : busy ? '保存中' : externalChanged ? '外部变更' :
    failed ? '同步失败' : doc.readOnly ? '只读' : dirty ? '未保存' : '已同步'
  const sync = el('span', 'sync' + (dirty || externalChanged || failed ? ' pending' : ''),
    icon(failed || externalChanged ? 'warning' : doc.readOnly ? 'lock' : dirty ? 'edit' : 'synced', 15), label)
  clear(topbar, left, search, crumb, modes, el('div', 'header-actions', sync,
    button('star', starred ? '取消收藏' : '收藏文档', () => actions.toggleStarDoc(), starred ? 'starred' : ''),
    button('history', '历史版本', ctx.history), right))
}

function stageView(next, prev) {
  const { activeDoc: doc, parsedDoc, editorText, workspace, viewMode } = next
  if (!doc) {
    page = editor = spyAnchors = null
    if (!next.ready && !next.toast) return
    const ready = next.ready
    clear(stage, el('div', 'welcome', icon('logo', 54),
      el('h2', '', ready ? '打开一篇文档' : '无法打开知识库'),
      el('p', '', next.toast || '从侧栏选择文档，或新建第一篇笔记。'),
      ready && button('newFile', '新建文档', () => fileDialog(ctx, 'create'), 'primary', '新建文档'),
      ready && button('mount', '挂载外部文件夹', () => fileDialog(ctx, 'mount'), 'secondary', '挂载文件夹'),
      button('refresh', '重新加载', refresh, 'secondary', '重新加载')))
    return
  }
  const pathChanged = next.activeDocId !== prev.activeDocId
  const changed = pathChanged && !next.changingTree
  const switched = changed || viewMode !== prev.viewMode
  const stars = workspace.docPrefs[doc.docId]?.stars
  const display = { ...doc, text: editorText }
  if (viewMode === 'read') {
    if (!switched && parsedDoc === prev.parsedDoc && stars === prev.workspace?.docPrefs[doc.docId]?.stars) return
    const scroll = changed ? 0 : stage.scrollTop
    const query = !changed && page?.search.value
    editor = null
    page = reader(ctx, display, parsedDoc, stars)
    clear(stage, page.root)
    if (query) page.find(query)
    stage.scrollTop = scroll
  } else {
    if (switched) {
      const oldSource = changed ? null : editor?.source
      page = null
      editor = editorPane(ctx, display, viewMode)
      editor.display = display
      clear(stage, editor.root)
      editor.preview.addEventListener('scroll', outline.spy, { passive: true })
      editor.source.focus()
      if (oldSource) {
        editor.source.setSelectionRange(oldSource.selectionStart, oldSource.selectionEnd)
        editor.source.scrollTop = oldSource.scrollTop
      }
    } else if (pathChanged) Object.assign(editor.display, display)
    editor.update(next, switched || pathChanged)
  }
}

let previous = {}
function render(next) {
  const prev = previous
  previous = next
  const altered = (...fields) => fields.some(field => next[field] !== prev[field])
  if (altered('changingTree')) shell.inert = next.changingTree
  if (next.workspace.preferences !== prev.workspace?.preferences) layout()
  if (next.toast && next.toast !== prev.toast) toast(next.toast)
  if (altered('activeDoc', 'viewMode', 'dirty', 'busy', 'loadingDoc', 'externalChanged', 'syncState') ||
      next.workspace.starredDocs !== prev.workspace?.starredDocs) header(next)
  updateSidebar(next, prev)
  if (altered('activeDoc', 'externalChanged', 'viewMode', 'dirty') ||
      next.externalChanged && altered('editorText')) clear(notice, conflictPanel(ctx, next))
  stage.dataset.mode = next.viewMode
  stageView(next, prev)
  if (altered('parsedDoc', 'activeDoc', 'viewMode') || next.workspace.docPrefs !== prev.workspace?.docPrefs) {
    clearTimeout(outlineTimer)
    if (next.dirty && next.viewMode !== 'read') outlineTimer = setTimeout(() => outline.update(state()), 145)
    else outline.update(next)
  }
}

stage.addEventListener('scroll', outline.spy, { passive: true })
document.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.isComposing) return
  if (state().changingTree) {
    if (event.metaKey || event.ctrlKey) event.preventDefault()
    return
  }
  const key = event.key.toLowerCase()
  const dialog = document.querySelector('dialog[open]')
  if (key === 'escape' && !dialog) drawer()
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return
  if (dialog) {
    if (key === 's' || key === 'k') event.preventDefault()
    return
  }
  const shortcuts = {
    k: ctx.palette, s: () => save(), b: toggleLeft, '\\': toggleRight,
    1: () => mode('read'), 2: () => mode('split'), 3: () => mode('edit'),
  }
  if (key === 'f' && page) {
    event.preventDefault()
    page.search.select()
  } else if (Object.hasOwn(shortcuts, key)) {
    event.preventDefault()
    Promise.resolve(shortcuts[key]()).catch(report)
  }
})

subscribe(render)
render(state())
actions.bootstrap()
setInterval(() => { if (!document.hidden) actions.checkExternalChange() }, 4000)
window.addEventListener('focus', actions.checkExternalChange)
window.addEventListener('pagehide', actions.flushPreferences)
