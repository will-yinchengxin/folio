import { vi } from 'vitest'
import { createClient } from '../api/client'
import { browserRuntime } from '../api/runtime'
import type { Bootstrap, DocumentResult, Fields, FileNode, PostRoutes, RootNode, TrashItem } from '../types/api'

export const alpha = 'default:folder/Alpha.md'
export const beta = 'default:Beta.md'
export const removed = 'default:Removed.md'
export const docResponse = (docId: string, text = '# Alpha\n\nA note about #research', version = 'v1'): DocumentResult => {
  const relPath = docId.split(':').slice(1).join(':')
  return {
    doc: {
      docId, relPath, rootId: 'default', rootName: 'Notes', name: relPath.split('/').at(-1)!, ext: '.md',
      kind: 'markdown', readOnly: false, version, text, size: text.length, mtimeMs: 1000,
    },
    docPrefs: {},
    metadata: { frontmatter: { project: 'Folio' }, tags: ['research'], links: [], tasks: [] },
    backlinks: docId === alpha ? [{ docId: beta, name: 'Beta.md', relPath: 'Beta.md', rootName: 'Notes', lineNumber: 3, line: 'See [[Alpha]]' }] : [],
  }
}
export const file = (id: string): FileNode => {
  const { doc } = docResponse(id)
  return { type: 'file', docId: id, rootId: doc.rootId, name: doc.name!, relPath: doc.relPath, ext: doc.ext, kind: doc.kind }
}
export const rootNode = (first = alpha, second = beta): RootNode => ({
  type: 'root', id: 'default', rootId: 'default', name: 'Notes', path: '/tmp/notes', builtin: true, readOnly: false, exists: true,
  children: [
    { type: 'folder', rootId: 'default', relPath: 'folder', name: 'folder', children: [file(first)] },
    { type: 'folder', rootId: 'default', relPath: 'archive', name: 'archive', children: [] },
    file(second),
  ],
  fileCount: 2, folderCount: 2, truncated: false,
})
export const trashItem: TrashItem = {
  id: 'trash-1', kind: 'file', name: 'Removed.md', originalRootId: 'default', originalRelPath: 'Removed.md',
  deletedAtMs: 1000, size: 100, fileCount: 1,
}
export const bootstrapResponse = (preferences: Fields = {}): Bootstrap => ({
  workspace: {
    schemaVersion: 2, separateNotes: true, roots: [rootNode()], preferences,
    starredDocs: [], recentDocs: [], docPrefs: {},
  },
  tree: [rootNode()], docTypes: [{ kind: 'markdown', label: 'Markdown', editable: true, supportsSections: true,
    supportsReorder: true, extensions: ['.md'], defaultTemplate: '' }],
  defaultDocId: alpha, tags: [{ tag: 'research', count: 1, docIds: [beta] }], trashCount: 1,
  capabilities: { nativePicker: true, revealInFinder: true },
})

export function fakeBackend(preferences?: Fields) {
  const docs = new Map([
    [alpha, docResponse(alpha)], [beta, docResponse(beta, '# Beta\n\nSee [[Alpha]]')],
  ])
  const bootstrap = bootstrapResponse(preferences)
  let tree = bootstrap.tree
  let trash = [trashItem]
  const handlers = new Map<string, (body: unknown) => unknown>()
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    const route = String(url).split('/api/v1/')[1]
    const body = JSON.parse(String(init?.body ?? '{}'))
    const handler = handlers.get(route)
    if (handler) {
      const result = await handler(body)
      return result instanceof Response ? result : Response.json(result)
    }
    switch (route) {
      case 'bootstrap': return Response.json(bootstrap)
      case 'tree': return Response.json({ roots: bootstrap.workspace.roots, tree })
      case 'prefs/update': return Response.json({ workspace: bootstrap.workspace })
      case 'tags': return Response.json({ tags: bootstrap.tags })
      case 'doc/read': return docs.has(body.docId) ? Response.json(docs.get(body.docId)) :
        Response.json({ error: '文件不存在', code: 'NOT_FOUND', details: {} }, { status: 404 })
      case 'doc/backlinks': return Response.json({ docId: body.docId, backlinks: docs.get(body.docId)?.backlinks ?? [] })
      case 'trash/list': return Response.json({ items: trash })
      case 'assets/list': return Response.json({
        items: [],
        summary: { totalCount: 0, totalBytes: 0, savedBytes: 0, referencedCount: 0, unreferencedCount: 0, unreferencedBytes: 0, trashedCount: 0, trashedBytes: 0, offlineRoots: false },
      })
      case 'trash/restore':
        trash = []
        tree = [{ ...tree[0], children: [...tree[0].children, file(removed)] }]
        return Response.json({ tree, restoredPath: 'Removed.md', restoredDocId: removed, trashCount: 0 })
      default: throw new Error(`Fixture has no handler for ${route}`)
    }
  })
  const client = createClient(browserRuntime('', 'test'), fetcher)
  function on<K extends keyof PostRoutes>(route: K, handler: (body: PostRoutes[K][0]) =>
    PostRoutes[K][1] | Response | Promise<PostRoutes[K][1] | Response>) {
    handlers.set(route, body => handler(body as PostRoutes[K][0]))
  }
  const requests = (route: string) => fetcher.mock.calls
    .filter(([url]) => String(url).endsWith('/api/v1/' + route))
    .map(([, init]) => JSON.parse(String(init?.body ?? '{}')) as unknown)
  return { client, fetcher, docs, on, requests }
}
