import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { WorkspaceProvider } from '@ursi/workspace-shell'
import { createAgyModule } from './module'
import '@ursi/sidebar/style.css'
import './module.css'
import './standalone.css'

const agyModule = createAgyModule({ apiBaseUrl: '' })

function StandaloneApp() {
  const [collapsed, setCollapsed] = useState(false)
  const Provider = agyModule.Provider ?? (({ children }) => <>{children}</>)
  const Sidebar = agyModule.Sidebar
  const Workspace = agyModule.Workspace

  return (
    <WorkspaceProvider>
      <Provider>
        <div className="agy-standalone-layout">
          <aside className="agy-standalone-sidebar">
            <Sidebar
              collapsed={collapsed}
              collapse={() => setCollapsed(true)}
              expand={() => setCollapsed(false)}
            />
          </aside>
          <main className="agy-standalone-main">
            <Workspace />
          </main>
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
