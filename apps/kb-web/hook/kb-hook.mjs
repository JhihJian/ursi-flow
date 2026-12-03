#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const DEFAULT_BASE_URL = 'http://127.0.0.1:8098/api'
const DEFAULT_TIMEOUT_MS = 800

export function sha256Hex(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')
}

export function resolveTranscriptPath(input) {
  if (typeof input?.transcriptPath === 'string' && input.transcriptPath.trim()) {
    return input.transcriptPath.trim()
  }
  if (typeof input?.artifactDirectoryPath === 'string' && input.artifactDirectoryPath.trim()) {
    return join(input.artifactDirectoryPath.trim(), '.system_generated', 'logs', 'transcript.jsonl')
  }
  return null
}

/**
 * 从 Antigravity transcript.jsonl 中提取最后一条已完成的显式用户输入。
 */
export async function readLatestUserInput(transcriptPath) {
  const raw = await readFile(transcriptPath, 'utf8')
  const lines = raw.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line) continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (
      record?.type === 'USER_INPUT' &&
      record?.source === 'USER_EXPLICIT' &&
      record?.status === 'DONE' &&
      Number.isInteger(record?.step_index)
    ) {
      const content = typeof record.content === 'string' ? record.content : ''
      return { stepIndex: record.step_index, content }
    }
  }
  return null
}

function normalizePromptText(text) {
  return String(text ?? '').trim()
}

async function postJson(baseUrl, path, body, timeoutMs, fetchImpl) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (!res.ok) return null
    return await res.json().catch(() => null)
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export async function runHook(input, options = {}) {
  const env = options.env ?? process.env
  const event = input?.hookEventName

  // Worker Guard：后台提炼子进程自身触发的周期事件必须立即静默放行，杜绝递归自激
  if (env.KB_HOOK_WORKER === '1') {
    return event === 'Stop' ? { decision: 'stop' } : {}
  }

  const baseUrl = (options.baseUrl ?? env.KB_WEB_API_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
  const timeoutMs = Number(options.timeoutMs ?? env.KB_HOOK_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS
  const fetchImpl = options.fetch ?? globalThis.fetch

  const conversationId = typeof input?.conversationId === 'string' ? input.conversationId.trim() : ''
  const cwd = typeof input?.cwd === 'string' ? input.cwd.trim() : ''
  const transcriptPath = resolveTranscriptPath(input)
  const repoUri = typeof env.KB_REPO_URI === 'string' && env.KB_REPO_URI.trim() ? env.KB_REPO_URI.trim() : undefined

  if (event === 'SessionStart') {
    return {}
  }

  if (event === 'Stop') {
    if (
      input?.terminationReason === 'NO_TOOL_CALL' &&
      input?.continuationActive !== true &&
      conversationId &&
      transcriptPath &&
      cwd
    ) {
      const lastUserInput = normalizePromptText(input.lastUserInput)
      const payload = {
        conversationId,
        transcriptPath,
        cwd,
        ...(repoUri ? { repoUri } : {}),
        ...(lastUserInput ? { lastUserInputDigest: sha256Hex(lastUserInput) } : {}),
      }
      await postJson(baseUrl, '/hooks/turn-stop', payload, timeoutMs, fetchImpl)
    }
    return { decision: 'stop' }
  }

  if (event === 'PreInvocation') {
    if (!conversationId || !transcriptPath || !cwd) return {}

    let latest
    try {
      latest = await readLatestUserInput(transcriptPath)
    } catch {
      return {}
    }
    if (!latest) return {}

    const promptText = normalizePromptText(input?.lastUserInput || latest.content)
    const isCompact = promptText === '/compact'
    if (!promptText) return {}

    const res = await postJson(
      baseUrl,
      '/hooks/turn-start',
      {
        conversationId,
        transcriptPath,
        stepIndex: latest.stepIndex,
        promptDigest: sha256Hex(promptText),
        isCompact,
        cwd,
        ...(repoUri ? { repoUri } : {}),
      },
      timeoutMs,
      fetchImpl,
    )

    if (res?.injectReminder === true) {
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage:
                '提示：当前工作区已接入 kb 卡片盒知识库。面对项目约定、排障线索或架构取舍时，请先使用 kb_search / kb search 检索既有卡片，避免重复踩坑。',
            },
          },
        ],
      }
    }
    return {}
  }

  return {}
}

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  return raw ? JSON.parse(raw) : {}
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  let output = {}
  try {
    const input = await readStdin()
    output = await runHook(input)
  } catch {
    output = {}
  }
  process.stdout.write(JSON.stringify(output) + '\n')
}
