import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './module.css'
import { PaneSidebar } from './sidebar.tsx'
import { PaneProvider } from './store.tsx'
import { PaneWorkspace } from './terminal-pane.tsx'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <PaneProvider>
      <div
        style={{ display: 'flex', height: '100vh', width: '100vw' }}
        onContextMenu={(event) => event.preventDefault()}
      >
        <div style={{ width: 280, borderRight: '1px solid #d0d7de' }}>
          <PaneSidebar />
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <PaneWorkspace />
        </div>
      </div>
    </PaneProvider>
  </StrictMode>,
)
