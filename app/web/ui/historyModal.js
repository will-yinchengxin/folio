import { button, clear, copyButton, el, formatBytes, segmented, toast } from './dom.js'
import { confirmAction, modal, renderDiff } from './dialogs.js'
import { icon } from './icons.js'

export async function historyModal(ctx) {
  const { activeDoc: doc } = ctx.state()
  if (!doc) return
  const dialog = modal('历史版本 · ' + doc.name, 'history-modal')
  const list = el('div', 'timeline')
  const panel = el('div', 'history-view')
  const content = el('div', 'history-content')
  let mode = 'diff', selected, snapshot, current
  function display() {
    const modes = segmented([['diff', '改动对比', 'diff'], ['full', '完整预览', 'file']], mode,
      id => { mode = id; display() }, '版本视图')
    clear(panel, el('div', 'history-bar', modes), content)
    clear(content, mode === 'diff' ? renderDiff(snapshot.diff, '所选快照') : el('pre', 'full-text', snapshot.text))
    content.scrollTop = 0
  }
  async function select(entry, node) {
    current?.classList.remove('selected')
    current = node
    current.classList.add('selected')
    selected = entry
    clear(dialog.foot)
    clear(panel, el('p', 'empty', '正在读取快照…'))
    try {
      const data = await ctx.api.previewSnapshot({ docId: doc.docId, snapshotId: entry.snapshotId })
      if (!dialog.node.open || selected !== entry) return
      snapshot = data
      display()
      dialog.foot.append(copyButton(snapshot.text, '复制快照', true))
      if (!doc.readOnly) dialog.foot.append(button('history', '恢复此版本', restore, 'primary', '恢复此版本'))
    } catch (error) {
      if (selected === entry) clear(panel, el('p', 'form-error', error.message))
    }
  }
  async function restore() {
    const state = ctx.state()
    if (state.dirty || state.busy) return toast('请先保存或放弃当前草稿')
    if (state.activeDoc !== doc || state.externalChanged) return toast('磁盘内容已改变，请先重载最新版')
    const empty = !snapshot.text.trim() && !!doc.text.trim()
    if (!await confirmAction('恢复此版本', (empty ? '此快照将清空文档。' : '') +
      '将替换「' + doc.name + '」的全部内容，当前版本会自动备份。', '确认恢复', { danger: empty })) return
    dialog.lock(true)
    try {
      await ctx.api.restoreSnapshot({ docId: doc.docId, version: doc.version,
        snapshotId: selected.snapshotId, confirmEmpty: empty })
      if (await ctx.actions.openDoc(doc.docId)) {
        dialog.close()
        toast('已恢复所选版本')
      }
    } finally { dialog.lock(false) }
  }
  dialog.body.append(list, panel)
  dialog.show()
  try {
    const { snapshots } = await ctx.api.getHistory(doc.docId)
    if (!dialog.node.open) return
    if (!snapshots.length) {
      clear(dialog.body, el('p', 'empty', '还没有历史版本。首次保存改动后，可在这里找回原稿。'))
      return
    }
    for (const entry of snapshots) {
      const stamp = new Date(entry.mtimeMs).toLocaleString('zh-CN', { hour12: false })
      const node = button(null, entry.name, () => select(entry, node), 'snapshot')
      node.append(icon(entry.original ? 'book' : 'time', 15),
        el('span', '', entry.original ? '首次原稿' : stamp, el('small', '', formatBytes(entry.size))))
      list.append(node)
    }
    await select(snapshots[0], list.firstChild)
  } catch (error) { clear(dialog.body, el('p', 'form-error', error.message)) }
}
