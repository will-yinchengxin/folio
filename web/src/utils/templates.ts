export const templates = [
  { id: 'blank', label: '空白文档', body: '' },
  { id: 'meeting', label: '会议纪要', body: '# {{title}}\n\n日期：{{date}}\n与会人：\n\n## 议题\n\n## 讨论与决定\n\n## 行动项\n\n- [ ] 事项 / 负责人 / 截止日期\n' },
  { id: 'reading', label: '读书笔记', body: '# {{title}}\n\n日期：{{date}}\n作者：\n\n## 内容摘要\n\n## 摘录与页码\n\n## 思考与应用\n' },
  { id: 'journal', label: '日记 / 周记', body: '# {{title}}\n\n日期：{{date}}\n\n## 记录\n\n## 回顾\n\n## 下一步\n' },
  { id: 'rfc', label: '技术方案 RFC', body: '# {{title}}\n\n日期：{{date}}\n状态：草案\n\n## 背景与目标\n\n## 提议方案\n\n## 备选方案\n\n## 风险与验证\n\n## 待定问题\n' },
  { id: 'todo', label: '待办清单', body: '# {{title}}\n\n日期：{{date}}\n\n## 优先事项\n\n- [ ] \n\n## 后续事项\n\n- [ ] \n' },
] as const

export type TemplateId = typeof templates[number]['id']

export function localDate(date = new Date()) {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function isMarkdownName(name: string) {
  return !name.includes('.') || /\.(?:md|markdown|mdx)$/i.test(name)
}

export function templateContent(id: TemplateId, filename: string, date = new Date()) {
  if (id === 'blank' || !isMarkdownName(filename)) return undefined
  const title = filename.replace(/\.[^.]+$/, '')
  return templates.find(template => template.id === id)?.body
    .replace(/{{(title|date)}}/g, (_marker, field) => field === 'title' ? title : localDate(date))
}
