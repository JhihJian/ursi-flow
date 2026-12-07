import { region } from '@demand/react'
import { WorkspaceShell, useWorkspace } from '@ursi/workspace-shell'
import { useShellRegistry, PROFILES, REGISTRY, STORAGE_KEY } from './registry'

function HostButton({ kind, label }: { kind: { kind: string; id: string }; label: string }) {
  const { selection, select } = useWorkspace()
  const active = selection?.kind === kind.kind
  return (
    <button
      type="button"
      className={active ? 'ws-settings is-active' : 'ws-settings'}
      aria-pressed={active}
      onClick={() => select(active ? null : kind)}
    >
      {label}
    </button>
  )
}

export default function App() {
  const { modules, rightModules, views, profiles } = useShellRegistry()
  return (
    // 独立入口分区标在根上：DEMAND 里「独立入口能看到自己的版本号」指的是整个页面。
    <div
      className="app-standalone"
      {...region('standalone')}
      onContextMenu={(event) => event.preventDefault()}
    >
      <WorkspaceShell
      modules={modules}
      rightModules={rightModules}
      views={views}
      profiles={profiles}
      title="ursi workspace"
      settings={
        <>
          <HostButton kind={PROFILES} label="Profiles" />
          <HostButton kind={REGISTRY} label="Registry" />
        </>
      }
      storageKey={STORAGE_KEY}
    />
    </div>
  )
}
