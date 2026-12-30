import { useWorkspace, type ModuleSidebarProps, type WorkspaceModule } from '@ursi/workspace-shell'
import type { ReactNode } from 'react'
import { version } from '../package.json'
import { WorklogSidebar } from './sidebar.tsx'
import { WorklogProvider } from './store.tsx'
import { WorklogWorkspace } from './workspace.tsx'

export const WORKLOG_ITEM_KIND = 'worklog.entry'

export interface WorklogModuleOptions {
  apiBaseUrl?: string
}

function ShellWorklogSidebar(props: ModuleSidebarProps) {
  const { select } = useWorkspace()
  return (
    <WorklogSidebar
      {...props}
      onSelectItem={(id, label) => {
        select({ kind: WORKLOG_ITEM_KIND, id, label })
      }}
    />
  )
}

export function createWorklogModule(options: WorklogModuleOptions = {}): WorkspaceModule {
  const Provider = ({ children }: { children: ReactNode }) => (
    <WorklogProvider baseUrl={options.apiBaseUrl}>{children}</WorklogProvider>
  )

  return {
    id: 'worklog-web',
    title: '工作日报',
    version,
    Provider,
    Sidebar: (props) => <ShellWorklogSidebar {...props} />,
    Workspace: () => <WorklogWorkspace />,
    context: {
      kind: WORKLOG_ITEM_KIND,
      summary: (selection) => selection.label ?? selection.id,
    },
    defaultExpanded: true,
    keepMounted: true,
    collapsedSidebarSize: 32,
    minSidebarSize: 240,
  }
}
