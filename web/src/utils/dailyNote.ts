import { localDate } from './templates'

export function dailyNote(now = new Date()) {
  const date = localDate(now)
  const folderPath = '日记'
  const name = `${date}.md`
  const content = [
    `# ${date}`, '', '#日记', '', `日期：${date}`, '',
    '## 今日焦点', '', '- [ ] ', '', '## 记录', '', '## 回顾', '',
  ].join('\n')
  return { folderPath, name, relPath: `${folderPath}/${name}`, content }
}
