import { expect, it } from 'vitest'
import { buildBundleTarget, defaultBundleFileName, formatBundleBytes, missingDirectoriesSignature } from '../features/bundle/bundleHelpers'

it('derives portable filenames for a document, subfolder, root and multiple roots', () => {
  expect(defaultBundleFileName([{ kind: 'file', name: '发布记录.md' }])).toBe('发布记录.folio.zip')
  expect(defaultBundleFileName([{ kind: 'folder', name: 'release.v2' }])).toBe('release.v2.folio.zip')
  expect(defaultBundleFileName([{ kind: 'root', name: '本地知识库' }])).toBe('本地知识库.folio.zip')
  expect(defaultBundleFileName([{ kind: 'root', name: '本地知识库' }, { kind: 'root', name: 'tip' }])).toBe('Folio 工作区.folio.zip')
  expect(defaultBundleFileName([{ kind: 'file', name: 'bad:name;.txt' }])).toBe('bad_name_.folio.zip')
  expect(Array.from(defaultBundleFileName([{ kind: 'folder', name: '笔'.repeat(130) }]))).toHaveLength(120)
})

it('builds only the fields each target mode accepts and retains explicit false', () => {
  const draft = { customPath: ' ~/Notes ', rootName: ' 示例 ', mountAsRoot: false, existingRootId: 'default', subPath: ' 新目录 ', scratch: true }
  expect(buildBundleTarget('entry', { ...draft, mode: 'original' })).toEqual({ entryId: 'entry', mode: 'original' })
  expect(buildBundleTarget('entry', { ...draft, mode: 'customPath' })).toEqual({
    entryId: 'entry', mode: 'customPath', customPath: '~/Notes', rootName: '示例', mountAsRoot: false,
  })
  expect(buildBundleTarget('entry', { ...draft, mode: 'existingRoot' })).toEqual({
    entryId: 'entry', mode: 'existingRoot', existingRootId: 'default', subPath: '新目录',
  })
  expect(buildBundleTarget('entry', { ...draft, mode: 'existingRoot', subPath: '' })).toEqual({
    entryId: 'entry', mode: 'existingRoot', existingRootId: 'default',
  })
})

it('formats bundle sizes from bytes through gigabytes', () => {
  expect([0, 1023, 1536, 2 * 1024 ** 2, 4 * 1024 ** 3].map(formatBundleBytes)).toEqual([
    '0 B', '1023 B', '1.5 KB', '2.0 MB', '4.0 GB',
  ])
})

it('invalidates creation confirmation when the set of directories changes', () => {
  const approved = missingDirectoriesSignature(['/Notes/A', '/Notes/B'])
  expect(missingDirectoriesSignature(['/Notes/B', '/Notes/A'])).toBe(approved)
  expect(missingDirectoriesSignature(['/Notes/A', '/Notes/C'])).not.toBe(approved)
  expect(missingDirectoriesSignature(['/Notes/A'])).not.toBe(approved)
  expect(missingDirectoriesSignature([])).toBeNull()
  expect(missingDirectoriesSignature(['/A', '/B'])).not.toBe(missingDirectoriesSignature(['/A,/B']))
})
