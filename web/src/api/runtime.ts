import type { PostRoutes } from '../types/api'

interface RuntimeConnection {
  baseUrl: string
  token: string
}

type RevealTarget = PostRoutes['system/reveal'][0]
export type Runtime = RuntimeConnection & (
  | { mode: 'browser' }
  | {
      mode: 'tauri'
      native: {
        pickFolder(): Promise<PostRoutes['dialog/pick-folder'][1]>
        revealInFinder(target: RevealTarget): Promise<PostRoutes['system/reveal'][1]>
      }
    }
)

type Invoke = <T>(command: string, args?: RevealTarget) => Promise<T>
interface ServerInfo { port: number; token: string }

export async function resolveRuntime(
  host = globalThis as typeof globalThis & {
    __TAURI_INTERNALS__?: { invoke: Invoke }
    __TAURI__?: { core: { invoke: Invoke } }
  },
): Promise<Runtime> {
  const bridge = host.__TAURI__?.core ?? host.__TAURI_INTERNALS__
  if (bridge) {
    const invoke = async <T>(command: string, ...args: [] | [RevealTarget]): Promise<T> => {
      try {
        return await bridge.invoke<T>(command, ...args)
      } catch (error) {
        throw typeof error === 'string' ? new Error(error) : error
      }
    }
    const { port, token } = await invoke<ServerInfo>('get_server_info')
    if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string' || !token) {
      throw new Error('桌面宿主返回了无效的服务信息')
    }
    return {
      mode: 'tauri', baseUrl: `http://127.0.0.1:${port}`, token,
      native: {
        async pickFolder() { return { path: await invoke<string | null>('pick_folder') } },
        async revealInFinder({ docId, rootId, folderPath }) {
          await invoke<void>('reveal_in_finder', { docId, rootId, folderPath })
          return { ok: true }
        },
      },
    }
  }
  const meta = host.document.querySelector<HTMLMetaElement>('meta[name="workspace-token"]')
  const token = meta?.content
  if (token && token !== '__TOKEN__') meta.remove()
  if (host.location.search.includes('code=')) {
    host.history.replaceState(host.history.state, '', host.location.pathname + host.location.hash)
  }
  if (!token || token === '__TOKEN__') throw new Error('请使用启动时提供的一次性链接。链接已使用时，请重启 Folio 服务获取新链接。')
  return { mode: 'browser', baseUrl: '', token }
}
