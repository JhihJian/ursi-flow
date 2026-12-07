#!/usr/bin/env node
/**
 * Antigravity 会话状态插件（极简 tmux 原生版）。
 *
 * 在 Antigravity 生命周期钩子触发时，直接通过 `tmux set-option` 将当前会话的
 * 运行状态（`@status`：`running` / `idle`）与标题（`@title`）写入所在 tmux 会话。
 * 任何异常都不影响 Agent 主循环：
 * - `PreToolUse` 永远输出 `{"decision": "allow"}`
 * - 其余钩子永远输出 `{}`
 */

import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export function normalizeTitleText(raw) {
  if (typeof raw !== 'string') return null
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i)
  const body = (match ? match[1] : raw)
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!body) return null
  return body.length > 120 ? `${body.slice(0, 120).trimEnd()}…` : body
}

export function resolveHookStatus(eventName) {
  if (eventName === 'PreInvocation' || eventName === 'PreToolUse' || eventName === 'PostToolUse' || eventName === 'PostInvocation') {
    return 'running'
  }
  return 'idle'
}

function defaultSetTmuxOption(target, key, value) {
  execFileSync('tmux', ['set-option', '-t', target, key, value], { stdio: 'ignore', timeout: 2_000 })
}

export function handleHookPayload(payload = {}, options = {}) {
  const target = options.tmuxTarget || process.env.TMUX_PANE || ''
  const setOption = options.setTmuxOption || defaultSetTmuxOption
  if (target) {
    const status = resolveHookStatus(payload?.hookEventName)
    const title = normalizeTitleText(payload?.lastUserInput)
    try {
      setOption(target, '@status', status)
      if (title) setOption(target, '@title', title)
    } catch {
      // 旁路状态写入失败不影响 Agent 主循环
    }
  }
  if (payload?.hookEventName === 'PreToolUse') {
    return { decision: 'allow' }
  }
  return {}
}

async function readStdinJson() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  return JSON.parse(raw)
}

async function main() {
  let payload = {}
  try {
    payload = await readStdinJson()
  } catch {
    // ignore
  }
  let response = {}
  try {
    response = handleHookPayload(payload)
  } catch {
    response = payload?.hookEventName === 'PreToolUse' ? { decision: 'allow' } : {}
  }
  process.stdout.write(`${JSON.stringify(response)}\n`)
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  main()
}
