export class ApiError extends Error {
  constructor(message, status = 0, code = 'NETWORK_ERROR', details = {}) {
    super(message)
    this.name = 'ApiError'
    Object.assign(this, { status, code, details })
  }
}

const readToken = () => globalThis.document
  ?.querySelector('meta[name="workspace-token"], meta[name="kiwear-token"]')?.content ?? ''

// Pass a JSON payload and optional { signal }. Single-field operations also accept a scalar.
export function createApiClient({ fetchImpl = globalThis.fetch, getToken = readToken, baseUrl = '' } = {}) {
  const base = baseUrl.replace(/\/+$/, '')
  const prefix = base.endsWith('/api/v1') ? base : base + '/api/v1'

  async function post(route, payload, { signal } = {}) {
    const options = {
      method: 'POST', signal,
      headers: { 'X-Workspace-Token': getToken(), 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }
    let response, data
    try {
      signal?.throwIfAborted()
      response = await fetchImpl(prefix + '/' + route, options)
      data = await response.json()
      signal?.throwIfAborted()
    } catch (error) {
      if (signal?.aborted || error.name === 'AbortError') throw error
      if (!response) throw new ApiError('无法连接本地服务，请检查服务是否正在运行')
      if (response.ok) throw new ApiError('本地服务返回的数据格式无效', response.status, 'INVALID_JSON')
    }
    if (!response.ok) {
      const message = response.status === 403 ? '服务已重启，请刷新页面' : data?.error || '请求失败'
      throw new ApiError(message, response.status, data?.code ?? 'HTTP_ERROR', data?.details)
    }
    return data
  }

  const request = (route, field) => (body, options) =>
    post(route, field && typeof body === 'string' ? { [field]: body } : body, options)
  return {
    bootstrap: options => post('bootstrap', {}, options),
    getTree: options => post('tree', {}, options),
    addRoot: request('roots/add', 'path'),
    removeRoot: request('roots/remove', 'rootId'),
    readDoc: request('doc/read', 'docId'),
    checkDoc: request('doc/check', 'docId'),
    saveDoc: request('doc/save'),
    createDoc: request('doc/create'),
    createFolder: request('doc/folder'),
    renameDoc: request('doc/rename'),
    moveDoc: (docId, targetFolder, options) => post('doc/move', { docId, targetFolder }, options),
    renameFolder: (rootId, folderPath, newName, options) =>
      post('folder/rename', { rootId, folderPath, newName }, options),
    moveFolder: (rootId, folderPath, targetFolder, options) =>
      post('folder/move', { rootId, folderPath, targetFolder }, options),
    inspectFolder: (rootId, folderPath, options) => post('folder/inspect', { rootId, folderPath }, options),
    deleteFolder: (rootId, folderPath, options) => post('folder/delete', { rootId, folderPath }, options),
    deleteDoc: request('doc/delete'),
    getHistory: request('doc/history', 'docId'),
    previewSnapshot: request('doc/preview'),
    diffText: request('doc/diff'),
    restoreSnapshot: request('doc/restore'),
    search: request('search', 'query'),
    updatePrefs: request('prefs/update'),
  }
}
