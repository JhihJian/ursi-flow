declare module 'pi-agent-trajectory-viewer' {
  export interface TrajectoryStats {
    lines: number
    activeLines: number
    messages: number
    turns: number
    tools: number
  }

  export interface Turn {
    turn: number
    groups: Array<{ title: string; cells: unknown[] }>
  }

  export interface TurnBuilder {
    push(row: Record<string, unknown>, turnNo?: number, lineNo?: number): void
    finish(): Turn[]
    turns: Array<Turn | null>
  }
  export function createTurnBuilder(turnCount?: number): TurnBuilder

  export function TrajectoryViewer(props: {
    turns: unknown[]
    rows?: unknown[]
    diagnostics?: unknown[]
    sessionRevision?: number
    defaultDuration?: boolean
    defaultView?: string
    defaultQuery?: string
    className?: string
    onSelectionChange?: (selection: unknown) => void
  }): JSX.Element
}

declare module 'pi-agent-trajectory-viewer/style.css'
