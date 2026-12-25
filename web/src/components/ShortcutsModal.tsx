import { Dialog } from './Dialog'

const groups = [
  { title: '导航与检索', entries: [
    ['搜索与命令', 'Mod+K'], ['后退 / 前进', 'Mod+[ / Mod+]'],
    ['切换相邻标签（标签栏）', '← / →'], ['选择搜索结果并打开', '↑ / ↓、Enter'],
    ['展开 / 收起同篇命中', 'Alt+→ / Alt+←'], ['下一处 / 上一处文内命中', 'Enter / Shift+Enter'],
    ['打开标签操作菜单', 'Shift+F10'], ['选择菜单项', '↑ / ↓、Home / End'],
    ['打开快捷键速查', 'Mod+/'],
  ] },
  { title: '视图与专注', entries: [
    ['阅读 / 编辑 / 分栏', 'Mod+1 / 2 / 3'], ['切换文件侧栏', 'Mod+B'], ['切换检查器', 'Mod+\\'],
    ['切换专注模式', 'Mod+Shift+F'], ['关闭弹窗 / 侧栏抽屉或退出专注', 'Esc'],
    ['调节侧栏宽度（分隔条）', '← / →'], ['浏览图片（预览）', '← / →'],
    ['缩放 / 适应图片（预览）', '+ / - / 0'],
  ] },
  { title: '编辑与格式', entries: [
    ['查找（阅读）/ 查找替换（编辑）', 'Mod+F'], ['撤销 / 重做', 'Mod+Z / Mod+Shift+Z'],
    ['选择下一处相同文本（编辑）', 'Mod+D'], ['手动打开补全（编辑）', 'Ctrl+Space'],
    ['插入 Markdown 块 / 补全标签', '/ / #'], ['开始或延续 Markdown 列表', 'Enter'],
    ['从剪贴板贴图', 'Mod+V'], ['移动同级章节（大纲）', 'Alt+↑ / Alt+↓'],
  ] },
  { title: '文档与标签', entries: [
    ['打开今日笔记', 'Mod+Shift+D'], ['保存文档或段落', 'Mod+S'], ['关闭当前标签', 'Mod+W'],
    ['保存追加内容或单行文本', 'Enter'], ['取消段落编辑', 'Esc'],
  ] },
] as const

export function ShortcutsModal({ close }: { close: () => void }) {
  const mac = /Mac|iPhone|iPad/i.test(navigator.platform)
  return <Dialog title="快捷键速查" close={close} wide>
    <div className="dialog-body shortcuts-grid">
      {groups.map(group => <section key={group.title}>
        <h3>{group.title}</h3>
        <dl>{group.entries.map(([label, keys]) => <div key={label}>
          <dt>{label}</dt><dd><kbd>{keys.replaceAll('Mod+', mac ? '⌘' : 'Ctrl+')}</kbd></dd>
        </div>)}</dl>
      </section>)}
    </div>
    <footer className="dialog-actions"><button type="button" className="button primary" data-initial-focus onClick={close}>完成</button></footer>
  </Dialog>
}
