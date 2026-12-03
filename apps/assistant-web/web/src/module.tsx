import type { ReactNode } from 'react'
import type { WorkspaceModule } from '@ursi/workspace-shell'
import pkg from '../package.json'
import { AssistantSidebar } from './components/AssistantSidebar.tsx'
import { AssistantWorkspace } from './components/AssistantWorkspace.tsx'
import { AssistantProvider, AssistantStatus } from './context.tsx'
import type { AssistantModuleOptions } from './types.ts'
import './module.css'

export type {
  AssistantModelConfig,
  AssistantModuleOptions,
  ModuleCapability,
  ModuleSkill,
  PendingConfirm,
} from './types.ts'
export { AssistantProvider, useAssistant } from './context.tsx'

export function createAssistantModule(options: AssistantModuleOptions = {}): WorkspaceModule {
  const storageKey = options.storageKey ?? 'ursi.assistant'
  const capabilities = options.capabilities ?? []
  const streamFnFactory = options.streamFnFactory
  const useWorker = options.useWorker ?? true

  function Provider({ children }: { children: ReactNode }) {
    return (
      <AssistantProvider
        storageKey={storageKey}
        capabilities={capabilities}
        streamFnFactory={streamFnFactory}
        useWorker={useWorker}
      >
        {children}
      </AssistantProvider>
    )
  }

  return {
    id: 'assistant',
    title: '工作台助理',
    version: pkg.version,
    minSidebarSize: 320,
    keepMounted: true,
    Provider,
    Sidebar: AssistantSidebar,
    Workspace: AssistantWorkspace,
    context: {
      kind: 'assistant.session',
      summary: (sel) => sel.label ?? sel.id,
      Status: AssistantStatus,
    },
  }
}
