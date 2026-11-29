declare module 'pi-agent-trajectory-viewer' {
  export interface TrajectoryStats {
    lines: number
    activeLines: number
    messages: number
    turns: number
    tools: number
  }

  export interface ParsedSession {
    header: Record<string, unknown>
    rows: unknown[]
    diagnostics: unknown[]
    turns: unknown[]
    stats: TrajectoryStats
  }

  export function parsePiJsonl(text: string): ParsedSession

  export interface Turn {
    turn: number
    groups: Array<{ title: string; cells: unknown[] }>
  }
  /** 增量建 turn：push 一行，finish 出 turns。`turnNo` 由服务端索引给，`lineNo` 决定 record index。 */
  export interface TurnBuilder {
    push(row: Record<string, unknown>, turnNo?: number, lineNo?: number): void
    finish(): Turn[]
    /** 稀疏数组：按 turn 编号定位，未到达的是空位。 */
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

  export function ReadingOutline(props: {
    outline: {
      title: string
      turns: Array<{
        turn: number
        status?: string
        title: string
        context: Array<{ kind: string; label: string }>
        subagentCount: number
        compaction: boolean
      }>
    }
    activeTurn?: number | null
    onJump?: (turn: number | null, cardIndex?: number | null, mode?: string | null) => void
    className?: string
  }): JSX.Element

  export function useActiveReadingTurn(
    paneRef: { current: HTMLElement | null },
    anchorPrefix: string,
    turnCount: number,
    enabled?: boolean,
  ): number | null

  export function projectReadingTurns(turns: unknown[], options?: { rules?: unknown }): unknown[]

  export function Markdown(props: { value: string }): JSX.Element
  export function formatTime(value: number | null | undefined): string
  export function formatDuration(seconds: number | null | undefined): string
}

declare module 'pi-agent-trajectory-viewer/style.css'
