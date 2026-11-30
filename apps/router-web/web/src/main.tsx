import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { WorkspaceProvider } from '@ursi/workspace-shell'
import '@ursi/sidebar/style.css'
import './module.css'
import './standalone.css'
import { version } from '../package.json'
import { createRouterModule } from './module'

const routerModule = createRouterModule({ apiBaseUrl: '' })

function StandaloneApp() {
  const [collapsed, setCollapsed] = useState(false)
  const Provider = routerModule.Provider ?? (({ children }) => <>{children}</>)
  const Sidebar = routerModule.Sidebar
  const Workspace = routerModule.Workspace

  return (
    <WorkspaceProvider>
      <Provider>
        <div className="router-standalone-shell">
          <div className="router-standalone-topbar">
            <span className="router-standalone-brand">
              router-web · AI 任务路由、知识丰富与 Plannotator 把关台
            </span>
            <span className="router-standalone-ver">v{version}</span>
          </div>
          <div className="router-standalone-main">
            <aside className="router-standalone-aside">
              <Sidebar
                collapsed={collapsed}
                collapse={() => setCollapsed(true)}
                expand={() => setCollapsed(false)}
              />
            </aside>
            <main style={{ minWidth: 0, minHeight: 0, overflow: 'hidden' }}>
              <Workspace />
            </main>
          </div>
        </div>
      </Provider>
    </WorkspaceProvider>
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <StandaloneApp />
  </StrictMode>,
)
