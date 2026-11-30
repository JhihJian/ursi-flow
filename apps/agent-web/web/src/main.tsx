import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { AgentCardBoard } from './components/AgentCardBoard'
import { AgentProvider } from './store'
import './standalone.css'

function StandaloneApp() {
  const [selectedId, setSelectedId] = useState<string | null>(null)
  return (
    <AgentProvider piApiBaseUrl="/api/pi">
      <div className="agent-module agent-workspace" style={{ height: '100dvh' }}>
        <AgentCardBoard
          selectedId={selectedId}
          onSelect={(card) => setSelectedId(card?.cardId ?? null)}
        />
      </div>
    </AgentProvider>
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <StandaloneApp />
  </StrictMode>,
)
