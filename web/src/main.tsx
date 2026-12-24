import { createRoot } from 'react-dom/client'
import { App } from './App'
import { createClient } from './api/client'
import { subscribeWorkspace } from './api/events'
import { resolveRuntime } from './api/runtime'
import { createWorkbenchStore, errorMessage, WorkbenchContext } from './store/workbenchStore'
import './styles/tokens.css'
import './styles/themes.css'
import './styles/layout.css'
import './styles/components.css'
import 'katex/dist/katex.min.css'
import './styles/prose.css'

const root = createRoot(document.getElementById('root')!)

async function start() {
  let disposed = false
  let store: ReturnType<typeof createWorkbenchStore> | undefined
  let disconnect: (() => void) | undefined
  import.meta.hot?.dispose(() => {
    disposed = true
    disconnect?.()
    store?.getState().dispose()
    root.unmount()
  })
  try {
    const runtime = await resolveRuntime()
    if (disposed) return
    const api = createClient(runtime)
    store = createWorkbenchStore(api, undefined, runtime.mode === 'tauri')
    root.render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
    const { bootstrap, onEvent, setConnection } = store.getState()
    void bootstrap()
    disconnect = subscribeWorkspace(api.eventsUrl(), event => { void onEvent(event) }, setConnection)
  } catch (error) {
    if (disposed) return
    root.render(<main className="runtime-error" role="alert"><h1>无法启动 Folio</h1><p>{errorMessage(error)}</p></main>)
  }
}

void start()
