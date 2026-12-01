/**
 * 按设备维度的远端同步调度器：统一提供单飞互斥、防抖、失败指数退避与基础耗时统计。
 * 避免 watch 事件风暴与定时轮询在慢设备或异常设备上叠加触发。
 */

export interface RemoteSyncDeviceStats {
  device: string
  syncCount: number
  errorCount: number
  consecutiveFailures: number
  backoffMs: number
  nextAllowedAt: number
  lastDurationMs: number | null
  lastSuccessAt: number | null
  lastError: string | null
}

export interface RemoteSyncSchedulerOptions {
  baseBackoffMs?: number
  maxBackoffMs?: number
  now?: () => number
  onWarn?: (message: string) => void
}

export class RemoteDeviceSyncScheduler {
  private readonly inFlight = new Map<string, Promise<void>>()
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>()
  private readonly stats = new Map<string, RemoteSyncDeviceStats>()
  private readonly baseBackoffMs: number
  private readonly maxBackoffMs: number
  private readonly now: () => number
  private readonly onWarn: (message: string) => void

  constructor(options: RemoteSyncSchedulerOptions = {}) {
    this.baseBackoffMs = options.baseBackoffMs ?? 4_000
    this.maxBackoffMs = options.maxBackoffMs ?? 60_000
    this.now = options.now ?? (() => Date.now())
    this.onWarn = options.onWarn ?? ((msg) => console.warn(msg))
  }

  private ensureStats(device: string): RemoteSyncDeviceStats {
    let entry = this.stats.get(device)
    if (!entry) {
      entry = {
        device,
        syncCount: 0,
        errorCount: 0,
        consecutiveFailures: 0,
        backoffMs: 0,
        nextAllowedAt: 0,
        lastDurationMs: null,
        lastSuccessAt: null,
        lastError: null,
      }
      this.stats.set(device, entry)
    }
    return entry
  }

  /** 对单个设备的同步执行单飞互斥与退避控制。 */
  async run(
    device: string,
    fn: (device: string) => Promise<void>,
    options: { respectBackoff?: boolean } = {},
  ): Promise<void> {
    const existing = this.inFlight.get(device)
    if (existing) return existing

    const entry = this.ensureStats(device)
    const respectBackoff = options.respectBackoff ?? true
    if (respectBackoff && entry.nextAllowedAt > this.now()) {
      return
    }

    const startedAt = this.now()
    const task = (async () => {
      try {
        await fn(device)
        const finishedAt = this.now()
        entry.syncCount += 1
        entry.consecutiveFailures = 0
        entry.backoffMs = 0
        entry.nextAllowedAt = 0
        entry.lastDurationMs = Math.max(0, finishedAt - startedAt)
        entry.lastSuccessAt = finishedAt
        entry.lastError = null
      } catch (err) {
        const finishedAt = this.now()
        entry.syncCount += 1
        entry.errorCount += 1
        entry.consecutiveFailures += 1
        entry.backoffMs = Math.min(
          this.maxBackoffMs,
          this.baseBackoffMs * 2 ** (entry.consecutiveFailures - 1),
        )
        entry.nextAllowedAt = finishedAt + entry.backoffMs
        entry.lastDurationMs = Math.max(0, finishedAt - startedAt)
        entry.lastError = err instanceof Error ? err.message : String(err)
        this.onWarn(
          `[agy-web] 远端设备 ${device} 同步失败（第 ${entry.consecutiveFailures} 次），退避 ${entry.backoffMs}ms：${entry.lastError}`,
        )
      }
    })().finally(() => {
      this.inFlight.delete(device)
    })

    this.inFlight.set(device, task)
    return task
  }

  /** 对高频文件监听事件做防抖合并后再触发同步。 */
  schedule(device: string, fn: (device: string) => Promise<void>, delayMs = 500): void {
    const existing = this.debounceTimers.get(device)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.debounceTimers.delete(device)
      void this.run(device, fn)
    }, delayMs)
    timer.unref?.()
    this.debounceTimers.set(device, timer)
  }

  getStats(): RemoteSyncDeviceStats[] {
    return Array.from(this.stats.values(), (s) => ({ ...s }))
  }

  dispose(): void {
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer)
    }
    this.debounceTimers.clear()
  }
}
