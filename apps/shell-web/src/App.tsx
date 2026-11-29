import { region } from '@demand/react'
import { WorkspaceShell, useWorkspace } from '@ursi/workspace-shell'
import { useShellRegistry, PROFILES, REGISTRY, SETTINGS, STORAGE_KEY } from './registry'

function HostButton({ kind, label }: { kind: { kind: string; id: string }; label: string }) {
  const { select } = useWorkspace()
  return (
    <button type="button" className="ws-settings" onClick={() => select(kind)}>
      {label}
    </button>
  )
}

export default function App() {
  const { modules, rightModule, views, profiles } = useShellRegistry()
  return (
    // 独立入口分区标在根上：DEMAND 里「独立入口能看到自己的版本号」指的是整个页面。
    <div className="app-standalone" {...region('standalone')}>
      <WorkspaceShell
      modules={modules}
      rightModule={rightModule}
      views={views}
      profiles={profiles}
      title="ursi workspace"
      settings={
        <>
          <HostButton kind={PROFILES} label="Profiles" />
          <HostButton kind={REGISTRY} label="Registry" />
          <HostButton kind={SETTINGS} label="Settings" />
        </>
      }
      status="todo · 8090"
      storageKey={STORAGE_KEY}
    />
    </div>
  )
}
