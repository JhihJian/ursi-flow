import { useState, type FormEvent } from 'react'
import { Bot, RotateCcw, Send, Settings, ShieldAlert, Square } from 'lucide-react'
import { useAssistant } from '../context.tsx'
import { AssistantSvgGallery } from './AssistantSvgGallery.tsx'

export function AssistantPanel() {
  const {
    config,
    updateConfig,
    activeModuleId,
    loadedSkills,
    messages,
    streamingText,
    streamingThinking,
    isStreaming,
    error,
    pendingConfirm,
    sendPrompt,
    abort,
    reset,
    resolveConfirm,
  } = useAssistant()

  const [input, setInput] = useState('')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [baseUrlInput, setBaseUrlInput] = useState(config.baseUrl)
  const [apiKeyInput, setApiKeyInput] = useState(config.apiKey)
  const [modelInput, setModelInput] = useState(config.model)

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (!input.trim() || isStreaming) return
    const text = input
    setInput('')
    void sendPrompt(text)
  }

  const handleSaveSettings = (event: FormEvent) => {
    event.preventDefault()
    updateConfig({
      baseUrl: baseUrlInput.trim() || config.baseUrl,
      apiKey: apiKeyInput.trim(),
      model: modelInput.trim() || config.model,
    })
    setSettingsOpen(false)
  }

  return (
    <section className="ast-panel" aria-label="助理对话面板">
      <header className="ast-header">
        <div className="ast-header-info">
          <Bot size={14} />
          <span className="ast-badge" role="status">
            {activeModuleId
              ? `已加载 ${activeModuleId} (${loadedSkills.length} 技能)`
              : '通用助理'}
          </span>
        </div>
        <div className="ast-header-actions">
          <button
            type="button"
            className="ast-icon-btn"
            aria-label="模型设置"
            aria-expanded={settingsOpen}
            onClick={() => {
              setBaseUrlInput(config.baseUrl)
              setApiKeyInput(config.apiKey)
              setModelInput(config.model)
              setSettingsOpen((o) => !o)
            }}
          >
            <Settings size={13} />
          </button>
          <button
            type="button"
            className="ast-icon-btn"
            aria-label="清空对话"
            onClick={reset}
          >
            <RotateCcw size={13} />
          </button>
        </div>
      </header>

      {settingsOpen ? (
        <form className="ast-settings" aria-label="模型本地配置" onSubmit={handleSaveSettings}>
          <div className="ast-field">
            <label htmlFor="ast-cfg-url">接口地址</label>
            <input
              id="ast-cfg-url"
              type="text"
              value={baseUrlInput}
              onChange={(e) => setBaseUrlInput(e.target.value)}
            />
          </div>
          <div className="ast-field">
            <label htmlFor="ast-cfg-model">模型名称</label>
            <input
              id="ast-cfg-model"
              type="text"
              value={modelInput}
              onChange={(e) => setModelInput(e.target.value)}
            />
          </div>
          <div className="ast-field">
            <label htmlFor="ast-cfg-key">API Key</label>
            <input
              id="ast-cfg-key"
              type="password"
              value={apiKeyInput}
              onChange={(e) => setApiKeyInput(e.target.value)}
            />
          </div>
          <div className="ast-settings-actions">
            <button type="button" className="ast-btn" onClick={() => setSettingsOpen(false)}>
              取消
            </button>
            <button type="submit" className="ast-btn ast-btn--primary">
              保存配置
            </button>
          </div>
        </form>
      ) : null}

      <div className="ast-messages" role="log" aria-label="对话记录" aria-busy={isStreaming}>
        {messages.length === 0 && !isStreaming ? (
          <p className="ast-empty">输入需求，助理会自动感知当前页面并协助填写或查询。</p>
        ) : null}

        {messages.map((msg, idx) => {
          if (msg.role === 'user') {
            return (
              <div key={idx} className="ast-msg ast-msg--user">
                <span className="ast-msg-role">你</span>
                <div className="ast-msg-body">{msg.content}</div>
              </div>
            )
          }
          if (msg.role === 'assistant') {
            return (
              <div key={idx} className="ast-msg ast-msg--assistant">
                <span className="ast-msg-role">助理</span>
                {msg.content ? <div className="ast-msg-body">{msg.content}</div> : null}
                {msg.toolCalls && msg.toolCalls.length > 0 ? (
                  <div className="ast-tool-calls">
                    {msg.toolCalls.map((tc) => (
                      <span key={tc.id} className="ast-tool-chip">
                        调用 {tc.name}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            )
          }
          return (
            <div
              key={idx}
              className={msg.isError ? 'ast-tool-result is-error' : 'ast-tool-result'}
            >
              <span className="ast-tool-result-name">工具 {msg.toolName}</span>
              <span className="ast-tool-result-text">{msg.content.slice(0, 140)}</span>
            </div>
          )
        })}

        {isStreaming && (streamingText || streamingThinking) ? (
          <div className="ast-msg ast-msg--assistant ast-msg--streaming">
            <span className="ast-msg-role">助理</span>
            {streamingThinking ? (
              <div className="ast-thinking">{streamingThinking}</div>
            ) : null}
            {streamingText ? <div className="ast-msg-body">{streamingText}</div> : null}
          </div>
        ) : null}
      </div>

      {pendingConfirm ? (
        <div
          className="ast-confirm-card"
          role="alertdialog"
          aria-label="确认执行操作"
        >
          <div className="ast-confirm-head">
            <ShieldAlert size={14} />
            <span>确认执行 {pendingConfirm.toolName}</span>
          </div>
          <pre className="ast-confirm-args">
            {JSON.stringify(pendingConfirm.args, null, 2)}
          </pre>
          <div className="ast-confirm-actions">
            <button type="button" className="ast-btn" onClick={() => resolveConfirm(false)}>
              拒绝
            </button>
            <button
              type="button"
              className="ast-btn ast-btn--primary"
              onClick={() => resolveConfirm(true)}
            >
              允许执行
            </button>
          </div>
        </div>
      ) : null}

      {error ? (
        <div className="ast-error" role="alert">
          {error}
        </div>
      ) : null}

      <AssistantSvgGallery />

      <form className="ast-composer" aria-label="发送消息" onSubmit={handleSubmit}>
        <textarea
          aria-label="助理输入框"
          rows={2}
          placeholder="例如：帮我基于当前页面预填一张新卡片…"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              handleSubmit(e)
            }
          }}
        />
        <div className="ast-composer-actions">
          {isStreaming ? (
            <button
              type="button"
              className="ast-btn"
              aria-label="停止生成"
              onClick={abort}
            >
              <Square size={12} />
              <span>停止</span>
            </button>
          ) : (
            <button
              type="submit"
              className="ast-btn ast-btn--primary"
              disabled={!input.trim()}
            >
              <Send size={12} />
              <span>发送</span>
            </button>
          )}
        </div>
      </form>
    </section>
  )
}
