import { useTmuxStore } from '../tmux-context'
import type { DeviceMetrics } from '../store/tmux-store'
import type { ProcessUsage } from '../api/types'
import {
  diskPercent,
  formatKb,
  formatRate,
  formatUptime,
  latencyText,
  memoryBreakdown,
  memoryPercent,
  memoryText,
  percentText,
  sampledAtText,
} from '../resource-metrics'

/**
 * 设备资源面板：只列当前有 live 终端的设备。
 * 每台设备按 orca 资源面板的组织方式展示：内存构成条、带走势线的 CPU / 内存 / 延迟 / 磁盘、
 * 内存占用最高的进程，以及采样时间。开合由状态栏的「资源」按钮控制，
 * 关闭不影响轮询，状态栏仍要显示缩略指标。
 */
export function ResourcePanel() {
  const devices = useTmuxStore((state) => state.devices)
  const terminals = useTmuxStore((state) => state.terminals)
  const metricsByDevice = useTmuxStore((state) => state.metricsByDevice)
  const refreshMetrics = useTmuxStore((state) => state.refreshMetrics)
  const setResourcesOpen = useTmuxStore((state) => state.setResourcesOpen)

  const liveDevices: string[] = []
  for (const tab of terminals) {
    if (tab.state === 'live' && !liveDevices.includes(tab.device)) liveDevices.push(tab.device)
  }
  // 终端可能还在跑一台已从清单里移除的设备：清单外的不入面板。
  const shown = liveDevices.filter((device) => devices.some((item) => item.name === device))

  return (
    <aside className="tmux-resources" aria-label="设备资源">
      <header className="tmux-resources-head">
        <span className="tmux-resources-title">资源</span>
        <button
          type="button"
          className="tmux-resources-action"
          title="立即刷新"
          aria-label="立即刷新"
          disabled={shown.length === 0}
          onClick={() => {
            for (const device of liveDevices) void refreshMetrics(device)
          }}
        >
          ↻
        </button>
        <button
          type="button"
          className="tmux-resources-action"
          title="关闭资源面板"
          aria-label="关闭资源面板"
          onClick={() => setResourcesOpen(false)}
        >
          ×
        </button>
      </header>
      <div className="tmux-resources-body">
        {shown.map((device) => (
          <DeviceSection key={device} name={device} metrics={metricsByDevice[device]} />
        ))}
        {shown.length === 0 ? (
          <p className="tmux-resources-empty">当前没有连接中的设备。打开一个终端会话后开始采样。</p>
        ) : null}
      </div>
    </aside>
  )
}

function DeviceSection({ name, metrics }: { name: string; metrics?: DeviceMetrics }) {
  const sample = metrics?.sample ?? null
  const error = metrics?.error ?? null
  // 远端不是 Linux：这台设备就是没有资源可采样，整节不出现，不留一条假故障。
  if (metrics?.unsupported && !sample) return null
  const breakdown = sample ? memoryBreakdown(sample) : null
  const history = metrics?.history ?? []

  return (
    <section className="tmux-device">
      <div className="tmux-device-head">
        <span className="tmux-device-name">{name}</span>
        {sample?.hostname ? <span className="tmux-device-host">{sample.hostname}</span> : null}
      </div>
      {error ? <p className="tmux-device-error">采样失败：{error}</p> : null}
      {sample ? (
        <>
          <p className="tmux-device-meta">
            已运行 {formatUptime(sample.uptime_secs)}
            {sample.swap_total_kb > 0
              ? ` · 交换 ${formatKb(sample.swap_total_kb - sample.swap_free_kb)} / ${formatKb(sample.swap_total_kb)}`
              : ''}
          </p>
          {breakdown ? (
            <>
              <div className="tmux-memory-bar" aria-hidden="true">
                <span className="tmux-memory-used" style={{ width: `${breakdown.usedPercent}%` }} />
                <span className="tmux-memory-cache" style={{ width: `${breakdown.cachePercent}%` }} />
              </div>
              <p className="tmux-memory-legend">
                <span>
                  <i className="used" aria-hidden="true" />
                  已用 {formatKb(breakdown.usedKb)}
                </span>
                <span>
                  <i className="cache" aria-hidden="true" />
                  缓存 {formatKb(breakdown.cacheKb)}
                </span>
                <span>
                  <i className="free" aria-hidden="true" />
                  空闲 {formatKb(breakdown.freeKb)}
                </span>
              </p>
            </>
          ) : null}
          <MetricRow
            label="CPU"
            value={percentText(sample.cpu_percent)}
            detail={`负载 ${sample.load1.toFixed(2)} / ${sample.load5.toFixed(2)} / ${sample.load15.toFixed(2)} · ${sample.cores} 核`}
            samples={history.map((point) => point.cpuPercent)}
          />
          <MetricRow
            label="内存"
            value={percentText(memoryPercent(sample))}
            detail={memoryText(sample)}
            samples={history.map((point) => point.memoryPercent)}
          />
          <MetricRow
            label="延迟"
            value={latencyText(sample.latency_ms)}
            detail={`收 ${formatRate(metrics?.throughput?.rxBps ?? null)} · 发 ${formatRate(metrics?.throughput?.txBps ?? null)}`}
            samples={history.map((point) => point.latencyMs)}
          />
          {sample.disk ? (
            <MetricRow
              label="磁盘"
              value={percentText(diskPercent(sample))}
              detail={`${formatKb(sample.disk.used_kb)} / ${formatKb(sample.disk.total_kb)} · /`}
            />
          ) : null}
          {sample.processes.length > 0 ? <ProcessList processes={sample.processes} /> : null}
          <p className="tmux-device-foot">采样于 {sampledAtText(sample.sampled_at)}</p>
        </>
      ) : error ? null : (
        <p className="tmux-device-pending">采样中…</p>
      )}
    </section>
  )
}

function MetricRow({
  label,
  value,
  detail,
  samples,
}: {
  label: string
  value: string
  detail: string
  samples?: Array<number | null>
}) {
  return (
    <div className="tmux-metric">
      <span className="tmux-metric-label">{label}</span>
      <span className="tmux-metric-value">{value}</span>
      <span className="tmux-metric-detail">{detail}</span>
      {samples ? <Sparkline samples={samples} /> : null}
    </div>
  )
}

function ProcessList({ processes }: { processes: ProcessUsage[] }) {
  return (
    <div className="tmux-processes">
      <div className="tmux-processes-title">进程 · 内存前 {processes.length}</div>
      {processes.map((process) => (
        <div className="tmux-process-row" key={process.pid}>
          <span className="tmux-process-name" title={`${process.name}（pid ${process.pid}）`}>
            {process.name}
          </span>
          <span className="tmux-process-rss">{formatKb(process.rss_kb)}</span>
          <span className="tmux-process-mem">{process.mem_percent.toFixed(1)}%</span>
        </div>
      ))}
    </div>
  )
}

/** 走势线：从 0 起算，缺失点跳过；不足两点时画一条中线。 */
function Sparkline({ samples }: { samples: Array<number | null> }) {
  const width = 56
  const height = 14
  const values = samples.filter((value): value is number => value !== null)
  const max = Math.max(...values, 1)
  let points = `0,${height / 2} ${width},${height / 2}`
  if (values.length >= 2) {
    const step = width / (values.length - 1)
    points = values
      .map((value, index) => {
        const x = (index * step).toFixed(1)
        const y = (height - (value / max) * height).toFixed(1)
        return `${x},${y}`
      })
      .join(' ')
  }
  return (
    <svg
      className="tmux-metric-spark"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <polyline points={points} fill="none" stroke="currentColor" strokeWidth={1} />
    </svg>
  )
}
