import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { WorkspaceProvider } from '@ursi/workspace-shell'
import '@ursi/sidebar/style.css'
import './module.css'
import './standalone.css'
import { version } from '../package.json'
import { createKbModule } from './module'

const kbModule = createKbModule({ apiBaseUrl: '/api' })

function StandaloneApp() {
  const [collapsed, setCollapsed] = useState(false)
  const Provider = kbModule.Provider ?? (({ children }) => <>{children}</>)
  const Sidebar = kbModule.Sidebar
  const Workspace = kbModule.Workspace

  return (
    <WorkspaceProvider>
      <Provider>
        <div className="kb-standalone-shell">
          <div className="kb-standalone-topbar">
            <span className="kb-standalone-brand">kb-web · 卡片盒知识库</span>
            <span className="kb-standalone-ver">v{version}</span>
          </div>
          <div className="kb-standalone-main">
            <aside className="kb-standalone-aside">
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
