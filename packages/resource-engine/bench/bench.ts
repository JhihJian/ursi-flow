/**
 * resource-engine 性能基准：本机位置，不依赖远程设备。
 * 每项跑多轮取中位数，输出 JSON 便于改动前后对照。
 *
 * 用法：node --experimental-strip-types bench/bench.ts [--json]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ResourceEngine } from '../ts/index.ts'

const engine = new ResourceEngine()
const ROUNDS = Number(process.env.BENCH_ROUNDS ?? 20)

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

async function bench(name: string, setup: () => Promise<void>, run: () => Promise<unknown>) {
  await setup()
  // 预热
  for (let i = 0; i < 3; i++) await run()
  const samples: number[] = []
  for (let i = 0; i < ROUNDS; i++) {
    const t0 = performance.now()
    await run()
    samples.push(performance.now() - t0)
  }
  return { name, medianMs: Number(median(samples).toFixed(3)), minMs: Number(Math.min(...samples).toFixed(3)) }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ursi-bench-'))

const results: Array<{ name: string; medianMs: number; minMs: number }> = []

// 准备数据
fs.writeFileSync(path.join(tmp, 'medium.txt'), 'x'.repeat(256 * 1024))
fs.writeFileSync(path.join(tmp, 'small.txt'), 'hello\n')
for (let i = 0; i < 500; i++) fs.mkdirSync(path.join(tmp, 'dir', `d${i}`), { recursive: true })
for (let i = 0; i < 500; i++) fs.writeFileSync(path.join(tmp, 'dir', `f${i}.txt`), `${i}`)

const uri = (p: string) => `file://${path.join(tmp, p)}`

results.push(await bench('realize', async () => {}, () => engine.realize(uri(''))))
results.push(await bench('stat (small file)', async () => {}, () => engine.stat(uri(''), ['small.txt'])))
results.push(await bench('read (small)', async () => {}, () => engine.read(uri(''), ['small.txt'])))
results.push(await bench('read (256KB)', async () => {}, () => engine.read(uri(''), ['medium.txt'])))
results.push(await bench('write (small)', async () => {}, () => engine.write(uri(''), ['bench-w.txt'], 'bench', { overwrite: true })))
results.push(await bench('list (root, 1003 entries)', async () => {}, () => engine.list(uri(''), ['dir'])))
results.push(await bench('list (empty segments)', async () => {}, () => engine.list(uri(''), [])))
results.push(await bench('browse', async () => {}, () => engine.browse(uri('dir'))))
results.push(
  await bench('mkdir+delete', async () => {}, async () => {
    await engine.mkdir(uri(''), ['bench-dir'])
    await engine.delete(uri(''), ['bench-dir'])
  }),
)
results.push(await bench('stat x50 (concurrent)', async () => {}, () => Promise.all(Array.from({ length: 50 }, () => engine.stat(uri(''), ['small.txt'])))))
results.push(await bench('list x20 (concurrent)', async () => {}, () => Promise.all(Array.from({ length: 20 }, () => engine.list(uri(''), ['dir'])))))
results.push(await bench('exec (true)', async () => {}, () => engine.exec(uri(''), 'true')))
results.push(await bench('exec (echo) x10 concurrent', async () => {}, () => Promise.all(Array.from({ length: 10 }, () => engine.exec(uri(''), 'echo', ['x'])))))
// 引擎固定开销：批量串行小操作，每次 round 跑 100 次取总时间
results.push(await bench('stat x100 serial', async () => {}, async () => { for (let i = 0; i < 100; i++) await engine.stat(uri(''), ['small.txt']) }))
results.push(await bench('read x100 serial', async () => {}, async () => { for (let i = 0; i < 100; i++) await engine.read(uri(''), ['small.txt']) }))
results.push(await bench('realize x100 serial', async () => {}, async () => { for (let i = 0; i < 100; i++) await engine.realize(uri('')) }))

await engine.shutdown()
fs.rmSync(tmp, { recursive: true, force: true })

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(results, null, 2))
} else {
  for (const r of results) console.log(`${r.name.padEnd(30)} median=${String(r.medianMs).padStart(9)} ms  min=${r.minMs} ms`)
}
