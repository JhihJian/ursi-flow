/**
 * pane-web / pty-relay 弱网性能基准测试（不修改业务代码）。
 *
 * 通过可控 TCP 弱网代理量化以下指标：
 * 1. 按键回显延迟（Input-to-Echo RTT：P50 / P95 / Max）
 * 2. 上下行网络流量（Bytes / 吞吐率）
 * 3. TUI 刷屏 + 弱网限速下的队头阻塞延迟
 * 4. 半开黑洞（Blackhole）断连感知能力
 * 5. WriteBatcher 在 DEC Mode 2026 分包下的刷新延迟
 *
 * 用法：node --experimental-strip-types packages/pty-relay/bench/network-bench.ts [--json]
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer, connect, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ResourceEngine } from '@ursi/resource-engine'
import { createWriteBatcher } from '../../terminal/src/batcher.ts'
import { RawWsClient } from '../test/support/raw-ws-client.ts'
import { startRelayServer, stopRelayServer } from '../test/support/relay-server.ts'

interface ProxyOptions {
  upDelayMs?: number
  downDelayMs?: number
  jitterMs?: number
  downBytesPerSec?: number
  blackhole?: boolean
  /** 周期性突发微断流：每隔 stallIntervalMs 冻结转发 stallDurationMs，模拟弱网丢包 RTO 窗口 */
  stallIntervalMs?: number
  stallDurationMs?: number
}

interface ProxyStats {
  upBytes: number
  downBytes: number
  upChunks: number
  downChunks: number
}

class FaultyTcpProxy {
  private server: Server
  private sockets = new Set<Socket>()
  public port = 0
  public options: ProxyOptions
  public stats: ProxyStats = { upBytes: 0, downBytes: 0, upChunks: 0, downChunks: 0 }
  private stalledUntil = 0
  private stallTimer: ReturnType<typeof setInterval> | null = null

  private readonly targetPort: number

  constructor(
    targetPort: number,
    options: ProxyOptions = {},
  ) {
    this.targetPort = targetPort
    this.options = { ...options }
    this.server = createServer((clientSocket) => this.handleConnection(clientSocket))
  }

  async start(): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    const addr = this.server.address()
    if (!addr || typeof addr === 'string') throw new Error('proxy failed to bind')
    this.port = addr.port
    return this.port
  }

  async stop(): Promise<void> {
    this.stopStallLoop()
    for (const s of this.sockets) s.destroy()
    this.sockets.clear()
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
  }

  configure(options: ProxyOptions): void {
    this.options = { ...options }
    this.stopStallLoop()
    this.stalledUntil = 0
    if (options.stallIntervalMs && options.stallDurationMs) {
      const interval = options.stallIntervalMs
      const duration = options.stallDurationMs
      this.stallTimer = setInterval(() => {
        this.stalledUntil = performance.now() + duration
      }, interval)
      this.stallTimer.unref?.()
    }
  }

  private stopStallLoop(): void {
    if (this.stallTimer) {
      clearInterval(this.stallTimer)
      this.stallTimer = null
    }
  }

  resetStats(): void {
    this.stats = { upBytes: 0, downBytes: 0, upChunks: 0, downChunks: 0 }
  }

  private nextDelay(baseMs = 0): number {
    const jitter = this.options.jitterMs ?? 0
    const offset = jitter > 0 ? (Math.random() * 2 - 1) * jitter : 0
    const base = Math.max(0, Math.round(baseMs + offset))
    const stallLeft = Math.max(0, Math.round(this.stalledUntil - performance.now()))
    return base + stallLeft
  }

  private handleConnection(clientSocket: Socket): void {
    const upstreamSocket = connect({ port: this.targetPort, host: '127.0.0.1' })
    this.sockets.add(clientSocket)
    this.sockets.add(upstreamSocket)

    let downNextAt = performance.now()
    let upChain = Promise.resolve()
    let downChain = Promise.resolve()

    const cleanup = () => {
      this.sockets.delete(clientSocket)
      this.sockets.delete(upstreamSocket)
      clientSocket.destroy()
      upstreamSocket.destroy()
    }

    clientSocket.on('error', cleanup)
    upstreamSocket.on('error', cleanup)
    clientSocket.on('close', cleanup)
    upstreamSocket.on('close', cleanup)

    clientSocket.on('data', (chunk: Buffer) => {
      this.stats.upBytes += chunk.length
      this.stats.upChunks += 1
      if (this.options.blackhole) return
      const delay = this.nextDelay(this.options.upDelayMs)
      upChain = upChain.then(
        () =>
          new Promise<void>((resolve) => {
            const send = () => {
              if (!upstreamSocket.destroyed && !this.options.blackhole) {
                upstreamSocket.write(chunk)
              }
              resolve()
            }
            if (delay > 0) setTimeout(send, delay)
            else send()
          }),
      )
    })

    upstreamSocket.on('data', (chunk: Buffer) => {
      this.stats.downBytes += chunk.length
      this.stats.downChunks += 1
      if (this.options.blackhole) return

      const baseDelay = this.nextDelay(this.options.downDelayMs)
      const rate = this.options.downBytesPerSec
      let extraWait = 0
      const now = performance.now()
      if (rate && rate > 0) {
        const txMs = (chunk.length / rate) * 1000
        const startAt = Math.max(now + baseDelay, downNextAt)
        downNextAt = startAt + txMs
        extraWait = Math.max(0, Math.round(startAt - now))
      } else {
        extraWait = baseDelay
      }

      downChain = downChain.then(
        () =>
          new Promise<void>((resolve) => {
            const send = () => {
              if (!clientSocket.destroyed && !this.options.blackhole) {
                clientSocket.write(chunk)
              }
              resolve()
            }
            if (extraWait > 0) setTimeout(send, extraWait)
            else send()
          }),
      )
    })
  }
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))
  return Number(sorted[idx]!.toFixed(2))
}

function summarize(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b)
  return {
    count: sorted.length,
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    maxMs: sorted.length ? Number(sorted[sorted.length - 1]!.toFixed(2)) : 0,
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function runEchoBenchmark(
  proxyPort: number,
  sessionId: string,
  rounds: number,
): Promise<{ rtts: number[]; timedOut: number }> {
  const ws = await RawWsClient.connect(proxyPort, `/terminal/${sessionId}?cols=100&rows=30`)
  await ws.waitForText('meta')
  await ws.waitForOutput('ECHO_READY')

  const rtts: number[] = []
  let timedOut = 0
  for (let i = 0; i < rounds; i++) {
    const marker = `__K_${i}_${Math.random().toString(36).slice(2, 6)}__`
    const t0 = performance.now()
    ws.sendControl({ type: 'input', data: `${marker}\n` })
    try {
      await ws.waitForOutput(marker)
      rtts.push(performance.now() - t0)
    } catch {
      timedOut += 1
    }
  }

  ws.close()
  await ws.waitForClose().catch(() => {})
  ws.destroy()
  return { rtts, timedOut }
}

async function runTuiCongestionBenchmark(
  proxyPort: number,
  sessionId: string,
  rounds: number,
): Promise<{ rtts: number[]; timedOut: number }> {
  const ws = await RawWsClient.connect(proxyPort, `/terminal/${sessionId}?cols=100&rows=30&mode=flood`)
  await ws.waitForText('meta')
  await ws.waitForOutput('FLOOD_READY')

  const rtts: number[] = []
  let timedOut = 0
  for (let i = 0; i < rounds; i++) {
    const marker = `__TUI_ECHO_${i}__`
    const t0 = performance.now()
    ws.sendControl({ type: 'input', data: `${marker}\n` })
    try {
      await ws.waitForOutput(marker)
      rtts.push(performance.now() - t0)
    } catch {
      timedOut += 1
    }
    await sleep(100)
  }

  ws.close()
  await ws.waitForClose().catch(() => {})
  ws.destroy()
  return { rtts, timedOut }
}

async function runBlackholeDetectionBenchmark(
  proxy: FaultyTcpProxy,
  sessionId: string,
  observeMs = 2_500,
): Promise<{ detected: boolean; detectTimeMs: number | null }> {
  const ws = await RawWsClient.connect(proxy.port, `/terminal/${sessionId}?cols=80&rows=24`)
  await ws.waitForText('meta')
  await ws.waitForOutput('ECHO_READY')
  ws.sendControl({ type: 'input', data: 'PING_OK\n' })
  await ws.waitForOutput('PING_OK')

  const t0 = performance.now()
  proxy.options.blackhole = true

  // 注意 RawWsClient.waitForClose() 自带 3000ms 超时，因此 observeMs 必须小于 3000ms，
  // 否则会把 waitForClose 超时误判为检测到断连。
  const detected = await Promise.race([
    ws.waitForClose().then(() => true).catch(() => false),
    sleep(observeMs).then(() => false),
  ])

  const detectTimeMs = detected ? Number((performance.now() - t0).toFixed(2)) : null
  proxy.options.blackhole = false
  ws.destroy()
  return { detected, detectTimeMs }
}

async function runBatcherSplitBenchmark(): Promise<{ avgFlushMs: number; maxFlushMs: number }> {
  const delays: number[] = []
  for (let i = 0; i < 10; i++) {
    let writtenAt = 0
    const batcher = createWriteBatcher({
      write: () => {
        writtenAt = performance.now()
      },
      scheduleFrame: (cb) => Number(setTimeout(cb, 16)),
      cancelFrame: (id) => clearTimeout(id),
    })
    const t0 = performance.now()
    batcher.push(Buffer.from('\x1b[?2026hframe-part-1'))
    await sleep(30)
    batcher.push(Buffer.from('frame-part-2\x1b[?2026l'))
    await sleep(25)
    if (writtenAt > 0) delays.push(writtenAt - t0)
    batcher.dispose()
  }
  const avg = delays.length ? delays.reduce((a, b) => a + b, 0) / delays.length : 0
  return {
    avgFlushMs: Number(avg.toFixed(2)),
    maxFlushMs: delays.length ? Number(Math.max(...delays).toFixed(2)) : 0,
  }
}

async function main() {
  const tmp = mkdtempSync(join(tmpdir(), 'pty-relay-net-bench-'))
  const locationUri = pathToFileURL(realpathSync(tmp)).href
  const engine = new ResourceEngine()

  const { server, port } = await startRelayServer(engine, {
    launch({ sessionId, url }) {
      const mode = url.searchParams.get('mode') || 'echo'
      const cmd =
        mode === 'flood'
          ? // 模拟 agy TUI：持续输出带 DEC 2026 同步块的 ANSI 刷新帧，同时回显 stdin
            `node -e '
              process.stdout.write("FLOOD_READY\\n");
              const frame = "\\x1b[?2026h\\x1b[2J\\x1b[H" + "X".repeat(1400) + "\\x1b[?2026l\\n";
              const t = setInterval(() => process.stdout.write(frame), 40);
              process.stdin.on("data", (d) => process.stdout.write(d));
              process.stdin.on("end", () => { clearInterval(t); process.exit(0); });
            '`
          : 'stty -echo 2>/dev/null || true; printf "ECHO_READY\\n"; exec cat'
      return {
        locationUri,
        command: ['sh', '-lc', cmd],
        env: { TERM: 'xterm-256color' },
        meta: { type: 'meta', sessionId },
        data: { mode },
      }
    },
  })

  const proxy = new FaultyTcpProxy(port)
  await proxy.start()

  try {
    const log = (msg: string) => { if (!process.argv.includes('--json')) process.stderr.write(`${msg}\n`) }

    // 1. 直连基线（无延迟、无限速）
    log('Running [1/5] baselineEcho...')
    proxy.resetStats()
    proxy.configure({})
    const baseline = await runEchoBenchmark(proxy.port, 'bench-baseline', 25)
    const baselineStats = { ...proxy.stats }

    // 2. 弱网高延迟抖动（RTT ~100ms ± 30ms）
    log('Running [2/5] jitterEcho...')
    proxy.resetStats()
    proxy.configure({ upDelayMs: 50, downDelayMs: 50, jitterMs: 15 })
    const jitterNet = await runEchoBenchmark(proxy.port, 'bench-jitter', 20)
    const jitterStats = { ...proxy.stats }

    // 3. 无刷屏 + 突发微断流（模拟弱网丢包 RTO：每 1.5s 触发一次 1.2s 冻结，20 轮含间隔约 3s）
    log('Running [3/5] burstStallEcho...')
    proxy.resetStats()
    proxy.configure({ upDelayMs: 25, downDelayMs: 25, stallIntervalMs: 1_500, stallDurationMs: 1_200 })
    const burstStall = await runEchoBenchmark(proxy.port, 'bench-stall', 35)
    const burstStallStats = { ...proxy.stats }

    // 4. 半开黑洞断连检测（观察 2.5 秒）
    log('Running [4/5] blackholeDetection...')
    proxy.resetStats()
    proxy.configure({})
    const blackhole = await runBlackholeDetectionBenchmark(proxy, 'bench-blackhole', 2_500)

    // 5. WriteBatcher Mode 2026 分包延迟
    log('Running [5/5] mode2026SplitBatcher...')
    const batcher = await runBatcherSplitBenchmark()

    const report = {
      timestamp: new Date().toISOString(),
      scenarios: {
        baselineEcho: { ...summarize(baseline.rtts), timedOut: baseline.timedOut, traffic: baselineStats },
        jitterEcho: { ...summarize(jitterNet.rtts), timedOut: jitterNet.timedOut, traffic: jitterStats },
        burstStallEcho: { ...summarize(burstStall.rtts), timedOut: burstStall.timedOut, traffic: burstStallStats },
        blackholeDetection2_5s: blackhole,
        mode2026SplitBatcher: batcher,
      },
    }

    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      console.log('=== pane-web / pty-relay 弱网性能基线（无刷屏模型） ===')
      console.log('[1] 直连基线单键回显       :', report.scenarios.baselineEcho)
      console.log('[2] 100ms±30ms 抖动回显    :', report.scenarios.jitterEcho)
      console.log('[3] 无刷屏+突发微断流(RTO) :', report.scenarios.burstStallEcho)
      console.log('[4] 2.5s 半开黑洞感知      :', report.scenarios.blackholeDetection2_5s)
      console.log('[5] Mode2026 分包渲染      :', report.scenarios.mode2026SplitBatcher)
    }
  } catch (err) {
    console.error('Benchmark failed:', err)
    process.exitCode = 1
  } finally {
    const forceExit = setTimeout(() => process.exit(process.exitCode ?? 0), 1500)
    forceExit.unref?.()
    await Promise.race([
      Promise.allSettled([proxy.stop(), stopRelayServer(server), engine.shutdown()]),
      sleep(1200),
    ])
    rmSync(tmp, { recursive: true, force: true })
  }
  process.exit(process.exitCode ?? 0)
}

void main()
