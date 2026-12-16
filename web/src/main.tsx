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
  try {
    const runtime = await resolveRuntime()
    const api = createClient(runtime)
    const store = createWorkbenchStore(api, undefined, runtime.mode === 'tauri')
    root.render(<WorkbenchContext.Provider value={store}><App /></WorkbenchContext.Provider>)
    const { bootstrap, onEvent, setConnection } = store.getState()
    void bootstrap()
    const disconnect = subscribeWorkspace(api.eventsUrl(), event => { void onEvent(event) }, setConnection)
    import.meta.hot?.dispose(disconnect)
  } catch (error) {
    root.render(<main className="runtime-error" role="alert"><h1>无法启动 Folio</h1><p>{errorMessage(error)}</p></main>)
  }
}

void start()
