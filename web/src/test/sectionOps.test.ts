import { expect, it } from 'vitest'
import { moveSection, restoreOrder } from '../features/outline/sectionReorder'
import {
  appendNewSection, appendToSectionRange, deleteSectionRange, deleteSingleLine,
  replaceSectionRange, replaceSingleLine, sectionText,
} from '../features/reader/sectionOps'

const prefix = '\uFEFF---\r\n标签: 备注\r\n---\r\n序言\r\n'
const first = '## 章节一\r\n内容\r\n\r\n'
const second = '## 章节二\r\n末行'
const source = prefix + first + second

it('replaces inclusive ranges without consuming adjacent lines or the BOM', () => {
  expect(sectionText(source, 5, 7)).toBe(first)
  expect(replaceSectionRange(source, 5, 7, first)).toBe(source)
  expect(replaceSectionRange(source, 5, 6, '## 修改\n正文')).toBe(prefix + '## 修改\r\n正文\r\n\r\n' + second)
  expect(replaceSectionRange(source, 9, 9, '新末行')).toBe(source.replace('末行', '新末行'))
  expect(replaceSingleLine('\uFEFF账号: 示例\r备注', 1, '账号: 例子')).toBe('\uFEFF账号: 例子\r备注')
  expect(replaceSingleLine('甲\n乙', 1, '误\n操作')).toBe('甲\n乙')
  expect(deleteSectionRange(source, 0, 3)).toBe(source)
  expect(replaceSectionRange(source, 7, 10, '无效')).toBe(source)
})
it('appends before trailing separators and preserves EOF conventions', () => {
  expect(appendToSectionRange(source, 5, 7, '追加\n第二行\n')).toBe(source.replace('内容', '内容\r\n追加\r\n第二行'))
  expect(appendToSectionRange(source, 8, 9, '备注')).toBe(source + '\r\n备注')
  expect(appendToSectionRange('# 一\n \n\n# 二', 1, 3, '内容')).toBe('# 一\n内容\n \n\n# 二')
  expect(appendNewSection(source, 'markdown', '章节三', '甲\n乙')).toBe(source + '\r\n\r\n## 章节三\r\n甲\r\n乙')
  expect(appendNewSection('# 一\n', 'structured-txt', '二', '备注')).toBe('# 一\n\n# 二\n备注\n')
  expect(appendNewSection('', 'structured-txt', '一', '')).toBe('# 一')
})
it('deletes only the selected lines and tidies a section boundary', () => {
  expect(deleteSectionRange(source, 5, 7)).toBe(prefix + second)
  expect(deleteSectionRange(source, 8, 9)).toBe(prefix + first.trimEnd())
  expect(deleteSingleLine('甲\n\n乙\n丙\n', 3)).toBe('甲\n\n丙\n')
  expect(deleteSingleLine('甲\n乙', 2)).toBe('甲')
  expect(deleteSingleLine('甲', 1)).toBe('')
  expect(deleteSectionRange('序\n\n\n# 一\n\n# 二', 4, 5)).toBe('序\n\n# 二')
})
it('keeps the final newline and internal blank separators in legacy TXT moves', () => {
  const original = '\uFEFF序言\r\n#######章节一\r\n账号: 示例\r\n\r\n# 章节二\r\n备注\r\n'
  const result = moveSection(original, 'structured-txt', 0, 1)!
  expect(result.text).toBe('\uFEFF序言\r\n# 章节二\r\n备注\r\n\r\n#######章节一\r\n账号: 示例\r\n')
  expect(restoreOrder(result.text, 'structured-txt', result.prefs)?.text).toBe(original)
})

it('moves whitespace-only separator lines without detaching Markdown hard breaks', () => {
  const original = '# 甲\n正文  \n \t\n# 乙\n末行'
  const moved = moveSection(original, 'markdown', 1, 0)!
  expect(moved.text).toBe('# 乙\n末行\n \t\n# 甲\n正文  ')
  expect(restoreOrder(moved.text, 'markdown', moved.prefs)?.text).toBe(original)
})
