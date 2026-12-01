import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildPiTerminalCommand,
  decodeWsFrames,
  encodeWsBinary,
  encodeWsFrame,
  encodeWsText,
  tmuxSessionNameOf,
} from '../src/runtime/pty-bridge.ts'

describe('pty-bridge', () => {
  test('tmuxSessionNameOf 生成确定性的短会话名', () => {
    assert.equal(tmuxSessionNameOf('abc12345-6789-0000-1111-222233334444'), 'pi-abc12345-678')
    assert.equal(tmuxSessionNameOf('hello/world!@#'), 'pi-helloworld')
  })

  test('RFC 6455 WebSocket 文本与二进制帧编解码往返', () => {
    const textFrame = encodeWsText('{"type":"meta","sessionId":"s1"}')
    const binFrame = encodeWsBinary(Buffer.from('hello pty'))
    const combined = Buffer.concat([textFrame, binFrame])

    const decoded = decodeWsFrames(combined)
    assert.equal(decoded.remainder.length, 0)
    assert.equal(decoded.frames.length, 2)
    assert.equal(decoded.frames[0].opcode, 0x01)
    assert.equal(decoded.frames[0].payload.toString('utf8'), '{"type":"meta","sessionId":"s1"}')
    assert.equal(decoded.frames[1].opcode, 0x02)
    assert.equal(decoded.frames[1].payload.toString('utf8'), 'hello pty')
  })

  test('RFC 6455 解码带 mask 的客户端帧', () => {
    const payload = Buffer.from('{"type":"input","data":"ls\\n"}', 'utf8')
    const mask = Buffer.from([0x12, 0x34, 0x56, 0x78])
    const maskedPayload = Buffer.from(payload)
    for (let i = 0; i < maskedPayload.length; i += 1) {
      maskedPayload[i] ^= mask[i & 3]
    }
    const header = Buffer.from([0x81, 0x80 | payload.length])
    const frame = Buffer.concat([header, mask, maskedPayload])

    const decoded = decodeWsFrames(frame)
    assert.equal(decoded.frames.length, 1)
    assert.equal(decoded.frames[0].payload.toString('utf8'), payload.toString('utf8'))

    const ping = encodeWsFrame(0x09, Buffer.from('hi'))
    assert.equal(decodeWsFrames(ping).frames[0].opcode, 0x09)
  })

  test('buildPiTerminalCommand 组装 --session-id、--model、--thinking 与 home 环境变量', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'pi-pty-test-'))
    const homeDir = join(tempRoot, 'pi-home')
    const workDir = join(tempRoot, 'proj')
    mkdirSync(join(homeDir, 'sessions'), { recursive: true })
    mkdirSync(workDir, { recursive: true })
    writeFileSync(join(homeDir, 'settings.json'), '{}')

    try {
      const result = await buildPiTerminalCommand({
        sessionId: '11111111-2222-3333-4444-555555556666',
        isNew: true,
        home: homeDir,
        cwd: workDir,
        cols: 120,
        rows: 36,
        model: 'anthropic/claude-sonnet-4',
        thinkingLevel: 'high',
        initialPrompt: '检查测试',
      })

      assert.equal(result.homePath, homeDir)
      assert.equal(result.cwd, workDir)
      assert.equal(result.kind, 'local')
      assert.equal(result.locationUri, `file://${workDir}`)
      // 本机与远程同构：都包在登录 shell 里，参数逐个 shell 引用
      assert.equal(result.command[0], 'sh')
      assert.equal(result.command[1], '-lc')
      const script = result.command[2]
      assert.ok(script.startsWith("if command -v tmux >/dev/null 2>&1; then exec tmux new-session -A -s 'pi-11111111-222' -c "), script)
      assert.ok(script.includes(`-- 'env' 'PI_CODING_AGENT_DIR=${homeDir}' 'pi' '--session-id' '11111111-2222-3333-4444-555555556666'`), script)
      assert.ok(script.includes(`'--session-dir' '${join(homeDir, 'sessions')}'`), script)
      assert.ok(script.includes(`'--model' 'anthropic/claude-sonnet-4'`), script)
      assert.ok(script.includes(`'--thinking' 'high'`), script)
      assert.ok(script.includes(`'--' '检查测试'`), script)
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  test('buildPiTerminalCommand 远程 ssh:// 目录：pi home 取设备上的，不拿本机 home 顶替', async () => {
    // 测试环境没有 fs-web，解析不到设备就明确报错，而不是用本机 home 去远程起 pi
    await assert.rejects(
      buildPiTerminalCommand({
        sessionId: 'remote-conv-1',
        isNew: true,
        cwd: 'ssh://no-such-device/data/dev/ursi-flow',
        cols: 120,
        rows: 36,
      }),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.match(err.message, /no-such-device/)
        return true
      },
    )
  })

  test('buildPiTerminalCommand 拒绝不存在的工作目录', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'pi-pty-missing-'))
    const homeDir = join(tempRoot, 'pi-home')
    mkdirSync(homeDir, { recursive: true })
    writeFileSync(join(homeDir, 'settings.json'), '{}')

    try {
      await assert.rejects(
        buildPiTerminalCommand({
          sessionId: 'sess-missing-cwd',
          isNew: true,
          home: homeDir,
          cwd: join(tempRoot, 'does-not-exist'),
          cols: 80,
          rows: 24,
        }),
        /工作目录不存在/,
      )
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })
})
