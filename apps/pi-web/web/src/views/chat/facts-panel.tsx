import { useEffect, useRef, useState, type ReactNode } from 'react'
import { formatWhen } from '../sessions/lib/format'
import { fetchSessionFacts, type ModelChange, type SessionFacts } from './facts-api'

/**
 * 「本次运行」面板：这次会话实际上用了什么模型、看到哪些 skills、连了哪些 MCP server、
 * 有哪些工具可用。事实由服务端给出，面板只展示，不推断也不反查 pi home 的配置。
 *
 * 挂在页面顶栏内作为紧凑胶囊触发器，点击后以浮层展开详情，不独占一整行高度、不推挤对话区。
 * 拉不到事实（路由未上、无本地运行时、老会话）时整块不出现。
 */

/** 事实里缺项时的统一说法：是「没记」，不是「没有」。 */
const ABSENT = '未记录'

export interface FactsPanelProps {
  sessionId: string
  /** 事件流的节流计数：transcript、state、agent_settled 帧到达后递增，变一次重拉一次。 */
  tick: number
}

export function FactsPanel({ sessionId, tick }: FactsPanelProps) {
  const [open, setOpen] = useState(false)
  const [loaded, setLoaded] = useState<{ forId: string; facts: SessionFacts | null } | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)

  // 换会话时收起浮层并重拉；切换与卸载时中止在途请求，旧结果不会写进新会话的面板。
  useEffect(() => {
    setOpen(false)
  }, [sessionId])

  useEffect(() => {
    const controller = new AbortController()
    void fetchSessionFacts(sessionId, controller.signal).then((facts) => {
      if (controller.signal.aborted) return
      setLoaded({ forId: sessionId, facts })
    })
    return () => controller.abort()
  }, [sessionId, tick])

  // 点浮层外部或按 Esc 收起，避免遮挡对话区。
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  // 上一条会话的结果不能顶到这一条的标题上：对不上就当没拉到。
  const facts = loaded && loaded.forId === sessionId ? loaded.facts : null
  if (!facts) return null

  const source = facts.source === 'runtime' ? '实时' : '历史文件'

  // 会话文件里没有 system message：能确认的事实一个都没有，展开也没内容可看。
  // 刚建的对话也落在这一支，因此话不说满：只说没记，不猜原因。
  if (!facts.recorded) {
    return (
      <div className="pichat-facts" title={`本次运行（${source}）：此会话未记录运行事实`}>
        <span className="pichat-facts-pill is-muted">本次运行 · 未记录</span>
      </div>
    )
  }

  const summary = summaryOf(facts)

  return (
    <div className="pichat-facts" ref={rootRef}>
      <button
        type="button"
        className={`pichat-facts-pill${open ? ' is-open' : ''}`}
        aria-expanded={open}
        title={`${open ? '收起' : '展开'}本次运行（${source}）：${summary}`}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="pichat-facts-summary">{summary}</span>
        <span className="pichat-facts-caret" aria-hidden="true">{open ? '▴' : '▾'}</span>
      </button>
      {open ? (
        <div className="pichat-facts-popover" role="region" aria-label="本次运行详情">
          <div className="pichat-facts-popover-head">
            <span className="pichat-facts-title">本次运行</span>
            <span className="pichat-facts-source">{source}</span>
          </div>
          <FactsBody facts={facts} />
        </div>
      ) : null}
    </div>
  )
}

function FactsBody({ facts }: { facts: SessionFacts }) {
  const model = facts.model
  const listed = facts.skills.listed
  const read = facts.skills.read ?? []
  const readNames = new Set(read.map((skill) => skill.name))
  // 读过但没在清单里的 skill 也要露出来：它确实进过这次会话。
  const skillNames = [...(listed?.map((skill) => skill.name) ?? []), ...read.map((skill) => skill.name)].filter(
    (name, index, all) => all.indexOf(name) === index,
  )
  const servers = facts.mcp.servers
  const sections = facts.promptSectionKeys ?? null

  return (
    <dl className="pichat-facts-body">
      <FactRow label="模型">
        <span>{refText(model.initial)}</span>
        {model.current && refText(model.current) !== refText(model.initial) ? (
          <>
            <span className="pichat-facts-sep">→</span>
            <span>{refText(model.current)}</span>
          </>
        ) : null}
        {model.changes.length > 0 ? (
          <span className="pichat-facts-hint" title={changeLog(model.changes)}>
            中途切换过 {model.changes.length} 次
          </span>
        ) : null}
        <span className="pichat-facts-hint">思考级别 {model.thinkingLevel ?? ABSENT}</span>
      </FactRow>

      <FactRow label="Skills">
        {listed === null && facts.skills.read === null ? (
          <span className="pichat-facts-hint">{ABSENT}</span>
        ) : (
          <>
            <span className="pichat-facts-hint">列出 {listed?.length ?? 0} 个</span>
            {skillNames.length > 0 ? (
              <span className="pichat-facts-tags">
                {skillNames.map((name) => (
                  <span
                    key={name}
                    className={`pichat-facts-tag${readNames.has(name) ? ' is-read' : ''}`}
                  >
                    {name}
                    {readNames.has(name) ? <span className="pichat-facts-mark">已读取</span> : null}
                  </span>
                ))}
              </span>
            ) : null}
          </>
        )}
      </FactRow>

      <FactRow label="MCP">
        {servers === null ? <span className="pichat-facts-hint">{ABSENT}</span> : null}
        {servers !== null && servers.length === 0 ? (
          <span className="pichat-facts-hint">没有连 MCP server</span>
        ) : null}
        {servers !== null && servers.length > 0 ? (
          <span className="pichat-facts-tags">
            {servers.map((server) => (
              <span key={server} className="pichat-facts-tag">
                {server}
              </span>
            ))}
          </span>
        ) : null}
        {facts.mcp.note ? <span className="pichat-facts-hint">{facts.mcp.note}</span> : null}
      </FactRow>

      <FactRow label="工具">
        <span>{facts.tools.names === null ? ABSENT : `${facts.tools.names.length} 个`}</span>
      </FactRow>

      <FactRow label="提示词分区">
        {/* 只给个数，分区名一长串挤在行里没有价值：悬停可看全。 */}
        <span title={sections ? sections.join(' · ') : undefined}>
          {sections === null ? ABSENT : `${sections.length} 个`}
        </span>
      </FactRow>
    </dl>
  )
}

function FactRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="pichat-facts-row">
      <dt className="pichat-facts-label">{label}</dt>
      <dd className="pichat-facts-value">{children}</dd>
    </div>
  )
}

function refText(identity: { provider: string; model: string } | null): string {
  return identity ? `${identity.provider}/${identity.model}` : ABSENT
}

/** 折叠时的摘要：一行说清这次运行的主要事实。 */
function summaryOf(facts: SessionFacts): string {
  const model = facts.model.current ?? facts.model.initial
  const parts = [model ? `${model.provider}/${model.model}` : `模型${ABSENT}`]
  const skills = facts.skills.listed
  if (skills) parts.push(`${skills.length} 个 skill`)
  const servers = facts.mcp.servers
  if (servers && servers.length > 0) parts.push(`${servers.length} 个 MCP`)
  const tools = facts.tools.names
  if (tools) parts.push(`${tools.length} 个工具`)
  return parts.join(' · ')
}

/** 每次切换悬停可见：切换后的模型与切换时间。 */
function changeLog(changes: ModelChange[]): string {
  return changes.map((change) => `${formatWhen(change.at)} ${change.provider}/${change.model}`).join('\n')
}
