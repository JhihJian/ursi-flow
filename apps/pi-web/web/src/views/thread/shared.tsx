import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { SessionRow } from '../sessions/api'
import { formatBytes, formatWhen } from '../sessions/lib/format'
import type { useChatController } from '../chat/chat-context'

/**
 * 本地修订号：轨迹内容变一次加一。只在已就绪的内容上比较，加载中与出错都不算，
 * 否则加载本身会推动修订号，修订号又驱动加载，转成每秒十几次的重拉循环。
 */
/** `stats` 的最小形状：流模式与文件模式（索引分页）都满足。 */
export type AnyParsed = { ok: true; value: { stats: { turns: number; messages: number; tools: number } } } | { ok: false; message: string }

export function useRevision<T extends AnyParsed>(parsed: T | null): number {
  const [revision, setRevision] = useState(0)
  const last = useRef('')
  const fingerprint = parsed?.ok ? JSON.stringify(parsed.value.stats) : ''
  useEffect(() => {
    if (!fingerprint || last.current === fingerprint) return
    last.current = fingerprint
    setRevision((current) => current + 1)
  }, [fingerprint])
  return revision
}

/** 页面顶栏：标题（可带徽标）、工作目录、运行态、运行事实与右侧动作。 */
export function ThreadHeader({
  title,
  badge,
  cwd,
  facts,
  actions,
  state,
}: {
  title: string
  /** 紧贴在标题右侧的小标记，例如来源徽标。长标题先省略，徽标不会被截掉。 */
  badge?: ReactNode
  cwd: string
  /** 单行内嵌的「本次运行」胶囊与浮层，不额外占第二行。 */
  facts?: ReactNode
  actions?: ReactNode
  state?: ReactNode
}) {
  return (
    <header className="pichat-bar">
      <span className="pichat-bar-heading">
        <span className="pichat-bar-title">{title}</span>
        {badge}
      </span>
      <span className="pichat-bar-meta" title={cwd}>
        {cwd}
      </span>
      {state}
      <span className="pichat-bar-actions">
        {facts}
        {actions}
      </span>
    </header>
  )
}

/** 轨迹还没排出内容时的说明：有列表行就报文件大小、时间与轮次。 */
export function EmptyHint({
  row,
  stats,
  children,
}: {
  row: SessionRow | null
  stats: { turns: number; messages: number; tools: number } | null
  children?: ReactNode
}) {
  return (
    <div className="pichat-center">
      {children}
      {row ? (
        <p className="pichat-hint">
          {formatBytes(row.size)} · {formatWhen(row.modified)}
          {stats ? ` · ${stats.turns} 轮 · ${stats.messages} 条消息 · ${stats.tools} 次工具调用` : ''}
        </p>
      ) : null}
    </div>
  )
}

const UI_KIND_TEXT: Record<string, string> = { confirm: '需要确认', select: '请选择', input: '请填写' }

/** 扩展运行中弹出的确认、选择、输入请求。 */
export function UiRequestPanel({
  uiRequests,
  answer,
}: {
  uiRequests: ReturnType<typeof useChatController>['uiRequests']
  answer: ReturnType<typeof useChatController>['answer']
}) {
  const uiRequest = uiRequests[0]
  return (
    <div className="pichat-ui-request">
      <div className="pichat-ui-request-head">
        {UI_KIND_TEXT[uiRequest.kind] ?? '请处理'}
        <span className="pichat-label">{uiRequest.title}</span>
        {uiRequests.length > 1 ? <span className="pichat-count">还有 {uiRequests.length - 1} 个</span> : null}
      </div>
      {uiRequest.message ? <p className="pichat-ui-request-msg">{uiRequest.message}</p> : null}
      {uiRequest.kind === 'confirm' ? (
        <div className="pichat-ui-request-actions">
          <button
            type="button"
            className="pichat-button is-sm is-primary"
            onClick={() => void answer(uiRequest.requestId, true)}
          >
            同意
          </button>
          <button type="button" className="pichat-button is-sm" onClick={() => void answer(uiRequest.requestId, false)}>
            拒绝
          </button>
        </div>
      ) : null}
      {uiRequest.kind === 'select' ? (
        <div className="pichat-ui-request-actions">
          {(uiRequest.options ?? []).map((option) => (
            <button
              key={option}
              type="button"
              className="pichat-button is-sm"
              onClick={() => void answer(uiRequest.requestId, option)}
            >
              {option}
            </button>
          ))}
          <button type="button" className="pichat-link" onClick={() => void answer(uiRequest.requestId, undefined)}>
            取消
          </button>
        </div>
      ) : null}
      {uiRequest.kind === 'input' ? (
        <form
          className="pichat-ui-request-actions"
          onSubmit={(event) => {
            event.preventDefault()
            const value = new FormData(event.currentTarget).get('value')
            void answer(uiRequest.requestId, typeof value === 'string' ? value : '')
          }}
        >
          <input name="value" className="pichat-input" placeholder={uiRequest.placeholder ?? ''} autoFocus />
          <button type="submit" className="pichat-button is-sm is-primary">
            提交
          </button>
        </form>
      ) : null}
    </div>
  )
}
