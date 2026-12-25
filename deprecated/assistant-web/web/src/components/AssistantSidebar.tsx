import { SidebarFrame, type ModuleSidebarProps } from '@ursi/workspace-shell'
import { useAssistant } from '../context.tsx'
import { AssistantPanel } from './AssistantPanel.tsx'

export function AssistantSidebar({ collapsed, collapse, expand, dock }: ModuleSidebarProps) {
  const { activeModuleId, loadedSkills } = useAssistant()

  if (dock === 'right') {
    return collapsed ? null : <AssistantPanel />
  }

  return (
    <SidebarFrame
      title="工作台助理"
      collapsed={collapsed}
      collapse={collapse}
      expand={expand}
      items={[
        ...(activeModuleId ? [{ label: '模块', value: activeModuleId }] : []),
        { label: '技能', value: String(loadedSkills.length) },
      ]}
    >
      <AssistantPanel />
    </SidebarFrame>
  )
}
