import { useWorkspace, type ModuleSidebarProps, type WorkspaceModule } from '@ursi/workspace-shell'
import type { ReactNode } from 'react'
import { version } from '../package.json'
import { PaneSidebar, type PaneModuleHost } from './sidebar.tsx'
import { PaneProvider } from './store.tsx'
import { PaneWorkspace } from './terminal-pane.tsx'

export const PANE_SESSION_KIND = 'pane-web.session'
export type { PaneModuleHost }

export interface PaneWebModuleOptions {
  apiBaseUrl?: string
  defaultCwd?: string
  host?: PaneModuleHost
}

function ShellPaneSidebar(props: ModuleSidebarProps & { host?: PaneModuleHost }) {
  const { select } = useWorkspace()
  return (
    <PaneSidebar
      {...props}
      onActivate={(id, label) => {
        select({ kind: PANE_SESSION_KIND, id, label })
      }}
    />
  )
}

export function createPaneModule(options: PaneWebModuleOptions = {}): WorkspaceModule {
  const Provider = ({ children }: { children: ReactNode }) => (
    <PaneProvider baseUrl={options.apiBaseUrl} defaultCwd={options.defaultCwd}>
      {children}
    </PaneProvider>
  )

  return {
    id: 'pane-web',
    title: 'Pane 终端',
    version,
    Provider,
    Sidebar: (props) => <ShellPaneSidebar {...props} host={options.host} />,
    Workspace: () => <PaneWorkspace host={options.host} />,
    context: {
      kind: PANE_SESSION_KIND,
      summary: (selection) => selection.label ?? selection.id,
    },
    keepMounted: true,
    hideMobileTabbar: true,
    collapsedSidebarSize: 32,
    minSidebarSize: 240,
  }
}
