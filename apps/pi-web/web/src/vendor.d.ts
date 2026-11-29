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
