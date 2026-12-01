import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { WorkspaceShell } from '@ursi/workspace-shell'
import './standalone.css'
import './module.css'
import { createCrossingModule } from './module.tsx'

const crossing = createCrossingModule({
  providers: {},
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <WorkspaceShell modules={[crossing]} title="crossing-web (standalone)" />
  </StrictMode>,
)
