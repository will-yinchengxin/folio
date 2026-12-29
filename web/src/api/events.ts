import type { WorkspaceEvent } from '../types/api'

export type Connection = 'connecting' | 'online' | 'reconnecting' | 'offline'

export function parseWorkspaceEvent(raw: string): WorkspaceEvent | null {
  try {
    const message = JSON.parse(raw)
    if (message?.type === 'heartbeat') return { type: 'heartbeat' }
    if (message?.type === 'resync' && message.reason === 'lagged' &&
        Number.isSafeInteger(message.skipped) && message.skipped > 0) {
      return { type: 'resync', reason: 'lagged', skipped: message.skipped }
    }
    if (message?.type === 'tree_changed' && (message.rootId === undefined || typeof message.rootId === 'string')) return message
    if (typeof message?.docId !== 'string' || typeof message.rootId !== 'string') return null
    if (message.type === 'doc_deleted') return message
    if (message.type === 'doc_changed' && typeof message.version === 'string' && typeof message.mtimeMs === 'number') return message
  } catch { /* Drop malformed messages and keep listening. */ }
  return null
}

export function subscribeWorkspace(
  url: string,
  onEvent: (event: WorkspaceEvent) => void,
  onState: (connection: Connection) => void,
  connect = (address: string) => new EventSource(address),
) {
  let source: EventSource | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let backoff = 500
  let stopped = false
  function reconnect() {
    source?.close()
    source = undefined
    onState('reconnecting')
    timer = setTimeout(open, backoff)
    backoff = Math.min(backoff * 2, 15000)
  }
  function open() {
    if (stopped) return
    let current: EventSource
    try { current = connect(url) }
    catch { reconnect(); return }
    source = current
    current.onopen = () => {
      if (stopped || current !== source) return
      backoff = 500
      onState('online')
    }
    current.addEventListener('workspace', (event: MessageEvent<string>) => {
      if (stopped || current !== source) return
      const message = parseWorkspaceEvent(event.data)
      if (message) onEvent(message)
    })
    current.onerror = () => {
      if (!stopped && current === source) reconnect()
    }
  }
  onState('connecting')
  open()
  return () => {
    stopped = true
    clearTimeout(timer)
    source?.close()
    onState('offline')
  }
}
