import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '@ursi/sidebar/style.css'
import './module.css'
import './standalone.css'
import { createKbModule } from './module'

const kbModule = createKbModule({ apiBaseUrl: '/api' })

function StandaloneApp() {
  const [collapsed, setCollapsed] = useState(false)
  const Provider = kbModule.Provider!
  const Sidebar = kbModule.Sidebar
  const Workspace = kbModule.Workspace

  return (
    <Provider>
      <div className="kb-standalone">
        <header className="kb-standalone-bar">
          <span>kb-web · 卡片盒知识库</span>
          <span className="kb-standalone-sub">v{kbModule.version}</span>
        </header>
        <div className="kb-standalone-body">
          <aside className="kb-standalone-sidebar">
            <Sidebar
              collapsed={collapsed}
              collapse={() => setCollapsed(true)}
              expand={() => setCollapsed(false)}
            />
          </aside>
          <main className="kb-standalone-workspace">
            <Workspace />
          </main>
        </div>
      </div>
    </Provider>
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <StandaloneApp />
  </StrictMode>,
)
