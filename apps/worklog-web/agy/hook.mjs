#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CLI_PATH = path.resolve(__dirname, '../server/src/cli.ts')

function resolveWorklogDir() {
  if (process.env.WORKLOG_DIR?.trim()) {
    return path.resolve(process.env.WORKLOG_DIR.trim())
  }
  const ursiHome = process.env.URSI_HOME?.trim() || path.join(os.homedir(), '.ursi')
  return path.join(ursiHome, 'worklog')
}

function readStdinJson() {
  try {
    const raw = readFileSync(0, 'utf-8').trim()
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

function inferProjectFromCwd(cwd) {
  if (!cwd || typeof cwd !== 'string') return undefined
  const base = path.basename(cwd).toLowerCase()
  return base ? base.replaceAll('-', '') : undefined
}

function handleSessionStart(payload) {
  const rootDir = resolveWorklogDir()
  if (!existsSync(rootDir) || !existsSync(CLI_PATH)) {
    return {}
  }

  const cwd = payload.cwd || (Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : '')
  const project = inferProjectFromCwd(cwd)

  try {
    const args = [CLI_PATH, 'list', '--status', 'active', '--dir', rootDir]
    const out = execFileSync(process.execPath, args, {
      encoding: 'utf-8',
      timeout: 3000,
    }).trim()
    if (!out || out.startsWith('（暂无工作记录')) return {}

    const lines = out.split('\n').filter(Boolean)
    const matched = project
      ? lines.filter((l) => l.toLowerCase().includes(`-${project}-`))
      : []
    const shown = (matched.length > 0 ? matched : lines).slice(0, 8)
    const hint = [
      `[worklog] 当前进行中工作记录（${rootDir}）：`,
      ...shown.map((l) => `- ${l}`),
      '延续相关主题时先读对应目录的 OUTLINE.md（完结总结与时间线）；新主题或阶段完结时按 worklog skill 维护。',
    ].join('\n')

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: hint,
          },
        },
      ],
    }
  } catch {
    return {}
  }
}

function handlePostToolUse(payload) {
  const targetPath = payload?.toolCall?.args?.Path
  if (!targetPath || typeof targetPath !== 'string') return {}

  const rootDir = resolveWorklogDir()
  const resolvedTarget = path.resolve(targetPath)
  const rel = path.relative(rootDir, resolvedTarget)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return {}

  const dirName = rel.split(path.sep)[0]
  if (!dirName || dirName.startsWith('.')) return {}
  const workDir = path.join(rootDir, dirName)
  if (!existsSync(workDir) || !existsSync(CLI_PATH)) return {}

  try {
    const out = execFileSync(process.execPath, [CLI_PATH, 'check', workDir], {
      encoding: 'utf-8',
      timeout: 3000,
    }).trim()
    if (out.includes('errors=0') && out.includes('warnings=0')) {
      return {}
    }
    return {
      overwriteResult: `文件已写入：${targetPath}\n\n[worklog 校验提示]\n${out}`,
    }
  } catch (err) {
    const output = err && typeof err === 'object' && 'stdout' in err
      ? String(err.stdout || '').trim()
      : String(err)
    return {
      overwriteResult: `文件已写入：${targetPath}\n\n[worklog 校验未通过]\n${output}`,
    }
  }
}

const payload = readStdinJson()
const eventName = payload.hookEventName

let result = {}
if (eventName === 'SessionStart') {
  result = handleSessionStart(payload)
} else if (eventName === 'PostToolUse') {
  result = handlePostToolUse(payload)
}

process.stdout.write(JSON.stringify(result))
