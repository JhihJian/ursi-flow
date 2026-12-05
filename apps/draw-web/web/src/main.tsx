import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { WorkspaceProvider } from '@ursi/workspace-shell'
import '@ursi/sidebar/style.css'
import './module.css'
import './standalone.css'
import { createDrawModule } from './module.tsx'

/** 独立入口：页面与接口同源，API 前缀固定为 `/api`（由 vite 代理到 draw-web 服务）。 */
const drawModule = createDrawModule({ apiBaseUrl: '/api' })

function StandaloneApp() {
  const [collapsed, setCollapsed] = useState(false)
  const Provider = drawModule.Provider!
  const Sidebar = drawModule.Sidebar
  const Workspace = drawModule.Workspace

  return (
    <WorkspaceProvider>
      <Provider>
        <div className="draw-standalone">
          <header className="draw-standalone-bar">
            <span className="draw-standalone-title">draw-web · 白板</span>
            <span className="draw-standalone-version">v{drawModule.version}</span>
          </header>
          <div className="draw-standalone-body">
            <aside className="draw-standalone-aside">
              <Sidebar
                collapsed={collapsed}
                collapse={() => setCollapsed(true)}
                expand={() => setCollapsed(false)}
                dock="left"
              />
            </aside>
            <main className="draw-standalone-main">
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
