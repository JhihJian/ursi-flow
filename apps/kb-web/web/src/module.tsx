import type { ReactNode } from 'react'
import type { Selection, WorkspaceModule } from '@ursi/workspace-shell'
import pkg from '../package.json'
import { createKbClient } from './api'
import { KbSidebar } from './components/KbSidebar'
import { KbWorkspace } from './components/KbWorkspace'
import { KbProvider, KbStatus } from './context'
import type { KbCommands, KbModuleOptions } from './types'
import './module.css'

export type {
  CardDetailResponse,
  CardEntity,
  CardLinks,
  CardRefPreview,
  CardSummary,
  CardsListResponse,
  CheckResponse,
  ConfigResponse,
  HealthResponse,
  IssueCounts,
  KbAgentDispatchOptions,
  KbAgentDispatchResult,
  KbCommands,
  KbIssue,
  KbModuleHost,
  KbModuleOptions,
  SearchHit,
  SearchResponse,
} from './types'

export type KbWorkspaceModule = WorkspaceModule & {
  commands: KbCommands
}

export function createKbModule(options: KbModuleOptions = {}): KbWorkspaceModule {
  const client = createKbClient(options.apiBaseUrl)
  const storageKey = options.storageKey ?? 'ursi.kb'
  const host = options.host

  function Provider({ children }: { children: ReactNode }) {
    return (
      <KbProvider client={client} host={host} storageKey={storageKey}>
        {children}
      </KbProvider>
    )
  }

  const commands: KbCommands = {
    search: ({ query, limit }) => client.search(query, limit),
    getCard: (id) => client.getCard(id),
  }

  return {
    id: 'kb',
    title: '知识库',
    version: pkg.version,
    minSidebarSize: 280,
    Provider,
    Sidebar: KbSidebar,
    Workspace: KbWorkspace,
    context: {
      kind: 'kb.card',
      summary: (selection: Selection) =>
        selection.label && selection.label !== selection.id
          ? `${selection.id} · ${selection.label}`
          : selection.id,
      Status: KbStatus,
    },
    commands,
  }
}
