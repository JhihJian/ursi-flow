export { WorkspaceShell } from './shell'
export { SidebarFrame } from './frame'
export { ProfilesEditor, createProfilesStore, useProfiles } from './profiles'
export { WorkspaceProvider, ShellProvider, useWorkspace, useOptionalWorkspace, useOptionalShell } from './context'
export { useLayoutMode, isCompactViewport, useVisualViewport } from './layout'
export type { LayoutMode, VisualViewportState } from './layout'
export type { CompanionMode } from './context'
export type {
  ModuleContext,
  ModuleSidebarProps,
  Selection,
  ShellHandle,
  WorkspaceAction,
  WorkspaceModule,
  WorkspaceProfile,
  WorkspaceShellProps,
  WorkspaceView,
} from './contracts'
export type {
  FilesHostBindings,
  FilesOpenTarget,
  FilesTarget,
  TerminalHostBindings,
} from './host'
export type { SidebarFrameProps } from './frame'
export type { ProfilesEditorProps, ProfilesStore, ProfilesStoreOptions } from './profiles'
