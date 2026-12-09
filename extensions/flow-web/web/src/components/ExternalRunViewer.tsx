import { useCallback, useEffect, useMemo, useState } from 'react'
import type { FlowDetail, RunView } from '../api'
import {
  currentNodeOf,
  eventSummary,
  formatTime,
  statusLabel,
  statusTone,
} from '../lib/flow'
import { Structure } from './Structure'
import { TrajectoryPanel } from './TrajectoryPanel'

interface StepSessionInfo {
  stepId: string
  nodeRef: string
  sessionId?: string
  available: boolean
  source?: 'session' | 'stdout'
}

interface ExternalRunPayload {
  flow: FlowDetail
  run: RunView
  stepSessions: Record<string, StepSessionInfo>
}

export function ExternalRunViewer(props: {
  apiBaseUrl: string
  runtimeDir: string
  runId: string
  sessionDir?: string
  logDir?: string
  flowFile?: string
}) {
  const [data, setData] = useState<ExternalRunPayload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [rightTab, setRightTab] = useState<'events' | 'trajectory'>('events')
  const [selectedStepId, setSelectedStepId] = useState<string | undefined>()

  const fetchRun = useCallback(async () => {
    const qs = new URLSearchParams({
      runtimeDir: props.runtimeDir,
      runId: props.runId,
    })
    if (props.sessionDir) qs.set('sessionDir', props.sessionDir)
    if (props.logDir) qs.set('logDir', props.logDir)
    if (props.flowFile) qs.set('flowFile', props.flowFile)
    const res = await fetch(`${props.apiBaseUrl}/external/run?${qs.toString()}`)
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
      throw new Error(body?.error?.message ?? `读取外部运行失败 (HTTP ${res.status})`)
    }
    return (await res.json()) as ExternalRunPayload
  }, [props.apiBaseUrl, props.runtimeDir, props.runId, props.sessionDir, props.logDir, props.flowFile])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    void fetchRun()
      .then((payload) => {
        if (cancelled) return
        setData(payload)
        setError(null)
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [fetchRun])

  useEffect(() => {
    if (!data?.run.active) return
    const timer = window.setInterval(() => {
      void fetchRun()
        .then((payload) => setData(payload))
        .catch(() => {})
    }, 1500)
    return () => window.clearInterval(timer)
  }, [data?.run.active, fetchRun])

  const stepList = useMemo(() => {
    if (!data) return []
    return Object.values(data.stepSessions)
  }, [data])

  useEffect(() => {
    if (!selectedStepId && stepList.length > 0) {
      const firstAvailable = stepList.find((s) => s.available) ?? stepList[0]
      if (firstAvailable) setSelectedStepId(firstAvailable.stepId)
    }
  }, [selectedStepId, stepList])

  const { visitedRefs, failedRefs, nodeNames } = useMemo(() => {
    const visited = new Set<string>()
    const failed = new Set<string>()
    const names = new Map<string, string>()
    if (!data) return { visitedRefs: visited, failedRefs: failed, nodeNames: names }
    for (const node of data.flow.nodes) names.set(node.ref, node.name)
    for (const ev of data.run.events) {
      if (ev.type === 'node.entered' && ev.nodeRef) visited.add(ev.nodeRef)
      if (ev.type === 'run.failed' && ev.nodeRef) failed.add(ev.nodeRef)
    }
    return { visitedRefs: visited, failedRefs: failed, nodeNames: names }
  }, [data])

  const openTrajectory = (stepId: string) => {
    setSelectedStepId(stepId)
    setRightTab('trajectory')
  }

  if (loading && !data) {
    return <div className="flow-embed-state">正在加载 Flow 运行状态...</div>
  }
  if (error && !data) {
    return <div className="flow-embed-state flow-error">{error}</div>
  }
  if (!data) {
    return <div className="flow-embed-state">未找到外部运行记录</div>
  }

  const { flow, run, stepSessions } = data
  const currentRef = currentNodeOf(run)
  const selectedSession = selectedStepId ? stepSessions[selectedStepId] : undefined

  return (
    <div className="flow-workspace flow-embed">
      <header className="flow-header">
        <div className="flow-title-wrap">
          <h1 className="flow-title">{flow.name}</h1>
          <span className={`flow-chip tone-${statusTone(run.status)}`}>
            {statusLabel(run.status)}
          </span>
          <span className="flow-id" title={run.runId}>
            run: {run.runId} · {run.stepCount} 步 · 执行器 {run.executor || 'pi'}
          </span>
        </div>
        <button
          type="button"
          className="flow-link"
          onClick={() => void fetchRun().then(setData).catch(() => {})}
        >
          刷新
        </button>
      </header>

      <div className="flow-embed-columns">
        <div className="flow-column flow-column-structure">
          <Structure
            detail={flow}
            {...(currentRef === undefined ? {} : { currentRef })}
            visitedRefs={visitedRefs}
            failedRefs={failedRefs}
            renderNodeExtra={(nodeRef) => {
              const steps = stepList.filter((s) => s.nodeRef === nodeRef)
              if (steps.length === 0) return null
              return (
                <div className="flow-node-sessions">
                  {steps.map((s) => (
                    <button
                      key={s.stepId}
                      type="button"
                      className="flow-button"
                      disabled={!s.available}
                      onClick={() => openTrajectory(s.stepId)}
                    >
                      查看会话轨迹{s.sessionId ? ` (${s.sessionId.slice(0, 8)})` : ''}
                    </button>
                  ))}
                </div>
              )
            }}
          />
        </div>

        <div className="flow-column flow-embed-right">
          <div className="flow-section-head">
            <div className="flow-embed-tabs">
              <button
                type="button"
                className={`flow-tab${rightTab === 'events' ? ' is-active' : ''}`}
                onClick={() => setRightTab('events')}
              >
                运行过程 ({run.events.length})
              </button>
              <button
                type="button"
                className={`flow-tab${rightTab === 'trajectory' ? ' is-active' : ''}`}
                onClick={() => setRightTab('trajectory')}
              >
                Pi 会话轨迹 ({stepList.filter((s) => s.available).length})
              </button>
            </div>
          </div>

          {rightTab === 'events' ? (
            <div className="flow-run">
              <div className="flow-run-meta">
                <span>开始 {formatTime(run.startedAt)}</span>
                <span>更新 {formatTime(run.updatedAt)}</span>
              </div>
              {run.failure ? (
                <p className="flow-error">
                  {run.failure.code}：{run.failure.message}
                </p>
              ) : null}
              <ol className="flow-events">
                {run.events.map((event) => {
                  const stepSession =
                    'stepId' in event && typeof event.stepId === 'string'
                      ? stepSessions[event.stepId]
                      : undefined
                  return (
                    <li key={`${event.seq}-${event.type}`} className="flow-event">
                      <span className="flow-event-seq">{event.seq}</span>
                      <span className="flow-event-time">{formatTime(event.at)}</span>
                      <span className="flow-event-text">
                        {eventSummary(event)}
                        {event.nodeRef !== undefined && nodeNames.has(event.nodeRef) ? (
                          <span className="flow-event-node"> · {nodeNames.get(event.nodeRef)}</span>
                        ) : null}
                        {stepSession?.available && event.type === 'node.entered' ? (
                          <>
                            {' '}
                            <button
                              type="button"
                              className="flow-inline-link"
                              onClick={() => openTrajectory(stepSession.stepId)}
                            >
                              轨迹
                            </button>
                          </>
                        ) : null}
                      </span>
                    </li>
                  )
                })}
              </ol>
            </div>
          ) : (
            <div className="flow-embed-traj-wrap">
              {stepList.length > 0 ? (
                <div className="flow-traj-step-select">
                  <label>
                    节点步骤：
                    <select
                      value={selectedStepId ?? ''}
                      onChange={(e) => setSelectedStepId(e.target.value || undefined)}
                    >
                      {stepList.map((s) => (
                        <option key={s.stepId} value={s.stepId} disabled={!s.available}>
                          {nodeNames.get(s.nodeRef) ?? s.nodeRef} ({s.stepId.slice(0, 8)}
                          {s.sessionId ? ` · ${s.sessionId.slice(0, 8)}` : ''})
                          {s.available ? '' : ' [无轨迹]'}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              ) : null}
              <TrajectoryPanel
                apiBaseUrl={props.apiBaseUrl}
                runtimeDir={props.runtimeDir}
                runId={props.runId}
                stepId={selectedStepId}
                sessionId={selectedSession?.sessionId}
                sessionDir={props.sessionDir}
                logDir={props.logDir}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
