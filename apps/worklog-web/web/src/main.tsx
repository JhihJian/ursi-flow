import '@ursi/sidebar/style.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './module.css'
import { WorklogSidebarContent } from './sidebar.tsx'
import './standalone.css'
import { WorklogProvider } from './store.tsx'
import { WorklogWorkspace } from './workspace.tsx'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <WorklogProvider>
      <div className="wl-standalone">
        <aside className="wl-standalone-aside">
          <div className="wl-standalone-brand">工作日报 · worklog-web</div>
          <WorklogSidebarContent />
        </aside>
        <main className="wl-standalone-main">
          <WorklogWorkspace />
        </main>
      </div>
    </WorklogProvider>
  </StrictMode>,
)
