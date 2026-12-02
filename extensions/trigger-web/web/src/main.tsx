import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { WorkspaceProvider } from '@ursi/workspace-shell'
import '@ursi/sidebar/style.css'
import './module.css'
import './standalone.css'
import { version } from '../package.json'
import { createTriggerModule } from './module'

const triggerModule = createTriggerModule()

function StandaloneApp() {
  const [collapsed, setCollapsed] = useState(false)
  const Provider = triggerModule.Provider ?? (({ children }) => <>{children}</>)
  const Sidebar = triggerModule.Sidebar
  const Workspace = triggerModule.Workspace

  return (
    <WorkspaceProvider>
      <Provider>
        <div className="trigger-standalone-shell">
          <div className="trigger-standalone-topbar">
            <span className="trigger-standalone-brand">
              trigger-web · 外部平台工单接入台
            </span>
            <span className="trigger-standalone-ver">v{version}</span>
          </div>
          <div className="trigger-standalone-main">
            <aside className="trigger-standalone-aside">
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
