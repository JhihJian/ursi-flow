import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { filterEntries, isValidDevice, joinDir, pickCandidate, splitInput } from '../src/listing.ts'
import type { DirEntry } from '../src/listing.ts'

test('splitInput 切出要列的目录与过滤前缀', () => {
  const vectors: { input: string; dir: string; prefix: string }[] = [
    { input: '', dir: '~', prefix: '' },
    { input: '~', dir: '~', prefix: '' },
    { input: '~/de', dir: '~', prefix: 'de' },
    { input: '/data/de', dir: '/data', prefix: 'de' },
    { input: '/data/', dir: '/data/', prefix: '' },
    { input: '/de', dir: '/', prefix: 'de' },
    { input: '/', dir: '/', prefix: '' },
    { input: 'ssh://nm105', dir: 'ssh://nm105/', prefix: '' },
    { input: 'ssh://nm105/srv/ap', dir: 'ssh://nm105/srv', prefix: 'ap' },
    { input: 'ssh://', dir: 'ssh://', prefix: '' },
  ]
  for (const vector of vectors) {
    assert.deepEqual(splitInput(vector.input), { dir: vector.dir, prefix: vector.prefix }, vector.input)
  }
})

test('splitInput 对已带尾斜杠的输入幂等', () => {
  for (const input of ['/data/', 'ssh://nm105/', 'ssh://nm105/srv/']) {
    assert.equal(splitInput(splitInput(input).dir).dir, splitInput(input).dir, input)
  }
})

const sample: DirEntry[] = [
  { name: 'data' },
  { name: 'Desktop' },
  { name: 'dev' },
  { name: 'deploy', note: '5 项' },
]

test('filterEntries 空串返回全部且保持顺序', () => {
  assert.deepEqual(filterEntries(sample, ''), sample)
  assert.deepEqual(
    filterEntries(sample, '').map((entry) => entry.name),
    ['data', 'Desktop', 'dev', 'deploy'],
  )
})

test('filterEntries 是前缀匹配，不是子串匹配', () => {
  assert.deepEqual(
    filterEntries(sample, 'de').map((entry) => entry.name),
    ['Desktop', 'dev', 'deploy'],
  )
  assert.deepEqual(filterEntries(sample, 'ata'), [])
})

test('filterEntries 大小写不敏感', () => {
  assert.deepEqual(
    filterEntries(sample, 'DESK').map((entry) => entry.name),
    ['Desktop'],
  )
  assert.deepEqual(filterEntries(sample, 'DePlOy').map((entry) => entry.name), ['deploy'])
})

test('filterEntries 不重排，也不复制条目以外的字段', () => {
  const matched = filterEntries([{ name: 'b' }, { name: 'a' }, { name: 'a2' }], 'a')
  assert.deepEqual(matched.map((entry) => entry.name), ['a', 'a2'])
  assert.deepEqual(filterEntries(sample, 'dep'), [{ name: 'deploy', note: '5 项' }])
})

test('pickCandidate 零个命中返回 null', () => {
  assert.equal(pickCandidate(sample, 'zz'), null)
})

test('pickCandidate 唯一命中返回条目名', () => {
  assert.equal(pickCandidate(sample, 'dat'), 'data')
  assert.equal(pickCandidate(sample, 'DESK'), 'Desktop')
})

test('pickCandidate 多个命中返回 null，让用户继续敲', () => {
  assert.equal(pickCandidate(sample, 'de'), null)
  assert.equal(pickCandidate(sample, ''), null)
})

test('isValidDevice 接受设备表里的设备名', () => {
  for (const name of ['nm105', 'a.b_c-1', 'NM105', '10.144.144.4', 'dev_1.a']) {
    assert.equal(isValidDevice(name), true, name)
  }
})

test('isValidDevice 拒绝空串、用户与端口、空白与非法首字符', () => {
  for (const name of ['', '-a', '.a', '_a', 'a b', 'a:b', 'user@host', 'a/b']) {
    assert.equal(isValidDevice(name), false, name)
  }
})

test('joinDir 目录拼子项，结果带尾斜杠可直接再切分', () => {
  const vectors: { dir: string; name: string; out: string }[] = [
    { dir: '~/', name: 'pro', out: '~/pro/' },
    { dir: '~', name: 'pro', out: '~/pro/' },
    { dir: 'file:///data', name: 'api', out: 'file:///data/api/' },
    { dir: 'ssh://nm105', name: 'srv', out: 'ssh://nm105/srv/' },
    { dir: 'ssh://nm105/srv/', name: 'app', out: 'ssh://nm105/srv/app/' },
    { dir: '/', name: 'data', out: '/data/' },
  ]
  for (const vector of vectors) {
    assert.equal(joinDir(vector.dir, vector.name), vector.out, `${vector.dir} + ${vector.name}`)
    // 与 splitInput 互逆：拼出来的目标再切一刀，目录就是它自己。
    assert.equal(splitInput(joinDir(vector.dir, vector.name)).dir, joinDir(vector.dir, vector.name))
  }
  assert.throws(() => joinDir('', 'x'), /dir 不能为空/)
})

test('listing 出口是纯函数，不发请求也不依赖 Node', () => {
  // 契约只定义说法：发请求的出口另有归属，所以这里不出现 fetch、node: 与模块级缓存。
  const source = readFileSync(new URL('../src/listing.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /node:/, 'src/listing.ts 里不得出现 node: 模块')
  assert.doesNotMatch(source, /\bfetch\s*\(/, 'src/listing.ts 不得发请求')
  assert.doesNotMatch(source, /^\s*(let|const)\s+\w+\s*=\s*new\s+(Map|Set|WeakMap)\b/m, 'src/listing.ts 不得持有模块级缓存')
})
