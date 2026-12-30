#!/usr/bin/env node
import path from 'node:path'
import { checkWorklogDir } from './core/check.ts'
import {
  checkAllWorklogs,
  createWorklog,
  finishWorklog,
  listWorklogs,
  resolveDefaultWorklogDir,
} from './core/store.ts'

function parseArgs(argv: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = []
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const next = argv[i + 1]
      if (next && !next.startsWith('--')) {
        flags[key] = next
        i++
      } else {
        flags[key] = true
      }
    } else {
      positional.push(arg)
    }
  }
  return { positional, flags }
}

function usage(): void {
  console.log(`用法：worklog <command> [options]

命令：
  new <主题> [--project <项目>] [--start YYYYMMDD] [--dir <根目录>]
      创建新工作目录及固定格式 OUTLINE.md
  finish <目录名> [--end YYYYMMDD] [--dir <根目录>]
      将状态标记为 done，补齐结束日期并重命名目录
  check [目录名或路径] [--dir <根目录>]
      校验目录名、OUTLINE.md 章节格式、断链、越界与递归索引可达性
  list [--status active|done|paused|dropped] [--project <项目>] [--dir <根目录>]
      列出工作记录摘要与校验问题数`)
}

function main(): number {
  const [cmd, ...rest] = process.argv.slice(2)
  if (!cmd || cmd === '-h' || cmd === '--help') {
    usage()
    return 0
  }

  const { positional, flags } = parseArgs(rest)
  const rootDir = typeof flags.dir === 'string'
    ? path.resolve(flags.dir)
    : resolveDefaultWorklogDir()

  if (cmd === 'new') {
    const topic = positional.join(' ').trim()
    if (!topic) {
      console.error('错误：缺少工作主题')
      return 1
    }
    const created = createWorklog(rootDir, {
      topic,
      project: typeof flags.project === 'string' ? flags.project : undefined,
      start: typeof flags.start === 'string' ? flags.start : undefined,
    })
    console.log(created.dirPath)
    return 0
  }

  if (cmd === 'finish') {
    const target = positional[0]
    if (!target) {
      console.error('错误：缺少目标目录名')
      return 1
    }
    const result = finishWorklog(
      rootDir,
      target,
      typeof flags.end === 'string' ? flags.end : undefined,
    )
    console.log(`已完成：${result.oldDirName} -> ${result.newDirName}`)
    return 0
  }

  if (cmd === 'list') {
    const items = listWorklogs(rootDir, {
      status: typeof flags.status === 'string' ? flags.status : undefined,
      project: typeof flags.project === 'string' ? flags.project : undefined,
    })
    if (items.length === 0) {
      console.log(`（暂无工作记录：${rootDir}）`)
      return 0
    }
    for (const item of items) {
      const checkTag = item.errorCount > 0
        ? `ERR:${item.errorCount}`
        : item.warningCount > 0
          ? `WARN:${item.warningCount}`
          : 'OK'
      console.log(
        `[${item.status}] ${item.dirName}  (${item.fileCount} md, ${checkTag})`,
      )
    }
    return 0
  }

  if (cmd === 'check') {
    const target = positional[0]
    if (target) {
      const candidate = path.isAbsolute(target) || target.startsWith('.')
        ? path.resolve(target)
        : path.join(rootDir, target)
      const res = checkWorklogDir(candidate)
      console.log(
        `${res.dirName}: ${res.totalMdFiles} md, reachable=${res.reachableFiles.length}, errors=${res.errorCount}, warnings=${res.warningCount}`,
      )
      for (const issue of res.issues) {
        const loc = issue.file ? `${issue.file}${issue.line ? `:${issue.line}` : ''} ` : ''
        console.log(`  [${issue.severity.toUpperCase()}][${issue.code}] ${loc}${issue.message}`)
      }
      return res.errorCount > 0 ? 1 : 0
    }

    const report = checkAllWorklogs(rootDir)
    console.log(
      `Root: ${report.rootDir} | dirs=${report.totalDirs} | valid=${report.validDirs} | errors=${report.errorCount} | warnings=${report.warningCount}`,
    )
    for (const item of report.items) {
      if (item.issues.length === 0) continue
      console.log(`\n${item.dirName}:`)
      for (const issue of item.issues) {
        const loc = issue.file ? `${issue.file}${issue.line ? `:${issue.line}` : ''} ` : ''
        console.log(`  [${issue.severity.toUpperCase()}][${issue.code}] ${loc}${issue.message}`)
      }
    }
    return report.errorCount > 0 ? 1 : 0
  }

  console.error(`未知命令：${cmd}`)
  usage()
  return 1
}

try {
  process.exitCode = main()
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exitCode = 1
}
