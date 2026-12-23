import { useCallback, useEffect, useMemo, useState } from 'react'
import { makeKey } from './api.ts'
import { useEditorStore } from './editor-store.ts'
import { useTreeStore } from './tree-store.ts'
import { useGitStore } from './git-store.ts'
import {
  GitPopover,
  flattenBranchNodes,
  flattenChangeRows,
  type GitPopoverState,
  type PopoverRowAction,
  type PopoverTreeRow,
} from './git-popover.tsx'
import { badgeCodeOf } from './git-store.ts'
import type { GitBranchNodeDto, GitBranchesDto, GitChangeDto, GitCommitDto } from '../../server/src/types.ts'

/** 弹层数据源：分支树、变更文件树或提交历史；rows 渲染时按 expanded 实时展开。 */
interface PopoverData {
  kind: 'branches' | 'changes' | 'commits'
  heading: string
  branches?: GitBranchesDto
  commits?: GitCommitDto[]
}

/** branches 数据 → 本地/远端拼好的行列表。 */
function branchRowsOf(
  dto: GitBranchesDto,
  expanded: Set<string>,
  toggleExpand: (key: string) => void,
): PopoverTreeRow[] {
  const withToggle = (rows: PopoverTreeRow[]): PopoverTreeRow[] =>
    rows.map((row) => (row.kind === 'dir' ? { ...row, onClick: () => toggleExpand(row.key) } : row))
  return [
    // 本地分支段
    ...withToggle(flattenBranchNodes(dto.locals, expanded)),
    // 远端分支段：顶层加「origin/」前缀的目录行作为分组标题已在树里，无需额外标题
    ...withToggle(flattenBranchNodes(dto.remotes, expanded)),
  ]
}

function changeFlagsOf(change: GitChangeDto): { staged: boolean; unstaged: boolean } {
  return {
    staged: change.index !== ' ' && change.index !== '?',
    unstaged: change.worktree !== ' ' || change.index === '?',
  }
}

/** 变更条目 → 目录树行，文件行点击打开，并附带暂存/取消暂存/放弃修改动作。 */
function changeRowsOf(
  workspaceId: string,
  changes: GitChangeDto[],
  expanded: Set<string>,
  toggleExpand: (key: string) => void,
  onOpenFile: ((key: string) => void) | undefined,
  onStage: (path: string[]) => void,
  onUnstage: (path: string[]) => void,
  confirmDiscardKey: string | null,
  onRequestDiscard: (key: string) => void,
  onConfirmDiscard: (path: string[], untracked: boolean) => void,
): PopoverTreeRow[] {
  const byPath = new Map(changes.map((c) => [c.path.join('/'), c]))
  const entries = changes.map((change) => {
    const { staged, unstaged } = changeFlagsOf(change)
    const label = staged && unstaged ? `S+${badgeCodeOf(change)}` : staged ? `S·${change.index}` : badgeCodeOf(change)
    return { path: change.path.join('/'), badge: label }
  })
  return flattenChangeRows(entries, expanded).map((row) => {
    if (row.kind === 'change-dir') return { ...row, onClick: () => toggleExpand(row.key) }
    const change = byPath.get(row.key)
    const actions: PopoverRowAction[] = []
    if (change) {
      const { staged, unstaged } = changeFlagsOf(change)
      const untracked = change.index === '?' && change.worktree === '?'
      if (unstaged) {
        const confirming = confirmDiscardKey === row.key
        actions.push({
          label: confirming ? '确认' : '↩',
          title: confirming
            ? untracked
              ? '再次点击以删除该未跟踪文件'
              : '再次点击以放弃该文件的本地修改'
            : untracked
              ? '放弃（删除未跟踪文件）'
              : '放弃本地修改',
          danger: confirming,
          onClick: () => {
            if (confirming) onConfirmDiscard(change.path, untracked)
            else onRequestDiscard(row.key)
          },
        })
        actions.push({ label: '+', title: '暂存此更改', onClick: () => onStage(change.path) })
      }
      if (staged) actions.push({ label: '−', title: '取消暂存', onClick: () => onUnstage(change.path) })
    }
    return {
      ...row,
      actions,
      onClick:
        onOpenFile &&
        (() =>
          onOpenFile(
            JSON.stringify([workspaceId, ...row.key.split('/')]),
          )),
    }
  })
}

/** 侧栏 git 摘要：分支 chip + 变更徽标 + 推送/拉取按钮。
 *  分支 chip 点击弹出本地/远端分支树；变更 chip 点击弹出当前目录的变更文件树（点文件打开）。
 *  ↑N 表示待推送（领先 upstream 的提交数），点击推送；↓M 表示待拉取，点击拉取。
 *  无 upstream 或数量为 0 时按钮禁用；同步失败在状态条显示错误，点击可关闭。 */
export function GitBar({ onOpenFile }: { onOpenFile?: (key: string) => void }) {
  const api = useTreeStore((state) => state.api)
  const workspaceId = useTreeStore((state) => state.activeWorkspaceId)
  const snapshot = useGitStore((state) => state.snapshot)
  const loading = useGitStore((state) => state.loading)
  const error = useGitStore((state) => state.error)
  const syncPhase = useGitStore((state) => state.sync.phase)
  const clearError = useGitStore((state) => state.clearError)
  const [data, setData] = useState<PopoverData | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null)
  const [commitMsg, setCommitMsg] = useState('')
  const [selectedCommitHash, setSelectedCommitHash] = useState<string | null>(null)
  const [confirmDiscardKey, setConfirmDiscardKey] = useState<string | null>(null)
  const [gitBusy, setGitBusy] = useState(false)
  const [gitActionError, setGitActionError] = useState<string | null>(null)

  const toggleExpand = useCallback((key: string): void => {
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  const closePopover = useCallback((): void => {
    setData(null)
    setAnchorEl(null)
    setSelectedCommitHash(null)
    setConfirmDiscardKey(null)
    setGitActionError(null)
  }, [])

  useEffect(() => {
    closePopover()
    setCommitMsg('')
  }, [workspaceId, closePopover])

  const runGitAction = useCallback(
    async (fn: () => Promise<void>): Promise<void> => {
      if (gitBusy) return
      setGitBusy(true)
      setGitActionError(null)
      try {
        await fn()
      } catch (err) {
        setGitActionError(err instanceof Error ? err.message : String(err))
      } finally {
        setGitBusy(false)
      }
    },
    [gitBusy],
  )

  const liveChanges = useMemo(
    () => (snapshot ? snapshot.changes.filter((change) => change.kind === 'file') : []),
    [snapshot],
  )
  const hasStaged = useMemo(
    () => liveChanges.some((c) => changeFlagsOf(c).staged),
    [liveChanges],
  )

  // rows 每次渲染按 expanded 实时展开；目录行 open 状态同步
  const popover: GitPopoverState | null = useMemo(() => {
    if (!data || !anchorEl) return null
    if (data.kind === 'branches' && data.branches) {
      return {
        anchor: anchorEl,
        heading: data.heading,
        rows: branchRowsOf(data.branches, expanded, toggleExpand),
      }
    }
    if (data.kind === 'changes' && workspaceId && snapshot) {
      const rows = changeRowsOf(
        workspaceId,
        liveChanges,
        expanded,
        toggleExpand,
        onOpenFile,
        (path) => void runGitAction(() => useGitStore.getState().stage(api, workspaceId, path)),
        (path) => void runGitAction(() => useGitStore.getState().unstage(api, workspaceId, path)),
        confirmDiscardKey,
        (key) => setConfirmDiscardKey(key),
        (path, untracked) => {
          setConfirmDiscardKey(null)
          void runGitAction(async () => {
            await useGitStore.getState().discard(api, workspaceId, path)
            if (untracked) {
              await useTreeStore.getState().refreshAll()
            } else {
              await useEditorStore.getState().refreshFile(api, makeKey(workspaceId, path))
            }
          })
        },
      )
      const commitReady = commitMsg.trim().length > 0 && hasStaged && !gitBusy
      const footer = liveChanges.length > 0 ? (
        <div className="wsx-git-commit-box">
          {gitActionError ? <div className="wsx-git-commit-error">{gitActionError}</div> : null}
          <div className="wsx-git-commit-row">
            <input
              className="wsx-git-commit-input"
              value={commitMsg}
              placeholder={hasStaged ? '提交说明（Enter 提交）' : '先点 + 暂存变更后再提交'}
              onChange={(e) => setCommitMsg(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && commitReady) {
                  const msg = commitMsg.trim()
                  void runGitAction(async () => {
                    await useGitStore.getState().commit(api, workspaceId, msg)
                    setCommitMsg('')
                  })
                }
              }}
            />
            <button
              type="button"
              className="wsx-git-commit-btn"
              disabled={!commitReady}
              onClick={() => {
                const msg = commitMsg.trim()
                void runGitAction(async () => {
                  await useGitStore.getState().commit(api, workspaceId, msg)
                  setCommitMsg('')
                })
              }}
            >
              提交
            </button>
          </div>
        </div>
      ) : undefined
      return {
        anchor: anchorEl,
        heading: `变更（${liveChanges.length} 文件 +${snapshot.additions}/-${snapshot.deletions}）`,
        rows,
        footer,
      }
    }
    if (data.kind === 'commits' && data.commits) {
      const rows: PopoverTreeRow[] = data.commits.map((commit) => {
        const selected = selectedCommitHash === commit.hash
        return {
          key: commit.hash,
          name: commit.subject || '(无提交说明)',
          depth: 0,
          kind: 'commit',
          meta: commit.shortHash,
          current: selected,
          title: `${commit.shortHash} · ${commit.author} · ${commit.date}\n${commit.subject}`,
          onClick: () => setSelectedCommitHash((cur) => (cur === commit.hash ? null : commit.hash)),
          detail: selected ? (
            <div className="wsx-git-commit-detail">
              <div className="wsx-git-commit-detail-meta">
                <span>{commit.shortHash}</span>
                <span>{commit.author}</span>
                <span>{commit.date.slice(0, 16).replace('T', ' ')}</span>
              </div>
              <div className="wsx-git-commit-detail-subject">{commit.subject}</div>
              {commit.body ? <pre className="wsx-git-commit-detail-body">{commit.body}</pre> : null}
            </div>
          ) : undefined,
        }
      })
      return {
        anchor: anchorEl,
        heading: data.heading,
        rows,
      }
    }
    return { anchor: anchorEl, heading: data.heading, rows: [] }
  }, [
    data,
    anchorEl,
    expanded,
    toggleExpand,
    workspaceId,
    snapshot,
    liveChanges,
    onOpenFile,
    runGitAction,
    api,
    commitMsg,
    hasStaged,
    confirmDiscardKey,
    gitBusy,
    gitActionError,
    selectedCommitHash,
  ])

  if (!workspaceId || (!snapshot && !error)) return null

  const retry = (): void => {
    clearError()
    void useGitStore.getState().refresh(api, workspaceId)
  }

  if (error) {
    return (
      <div className="wsx-git-bar">
        <button type="button" className="wsx-git-chip wsx-git-chip--error" onClick={retry} title={error}>
          git 状态获取失败，点击重试
        </button>
      </div>
    )
  }

  if (!snapshot) return null
  const branchLabel = snapshot.branch ?? 'detached'
  const changes = snapshot.changes.filter((change) => change.kind === 'file')
  const additions = snapshot.additions
  const deletions = snapshot.deletions
  // detached / 无 upstream 时不可同步；同步进行中禁用两个按钮
  const syncable = Boolean(snapshot.branch && snapshot.upstream) && !syncPhase
  const canPush = syncable && snapshot.ahead > 0
  const canPull = syncable && snapshot.behind > 0
  const upstreamTitle = snapshot.upstream ? `${branchLabel} → ${snapshot.upstream}` : branchLabel

  /** 收集分支树里所有目录路径（默认全展开用）。 */
  const collectDirPaths = (nodes: GitBranchNodeDto[], prefix = ''): string[] => {
    const paths: string[] = []
    for (const node of nodes) {
      if (node.kind === 'dir') {
        const path = prefix === '' ? node.name : `${prefix}/${node.name}`
        paths.push(path)
        paths.push(...collectDirPaths(node.children ?? [], path))
      }
    }
    return paths
  }

  /** 打开分支弹层：拉分支树，目录默认全展开；再点 chip 收起。 */
  const openBranches = (anchor: HTMLElement): void => {
    if (data?.kind === 'branches') {
      closePopover()
      return
    }
    setData({ kind: 'branches', heading: '分支加载中…' })
    setAnchorEl(anchor)
    void api
      .gitBranches(workspaceId)
      .then((dto) => {
        const initial = new Set([...collectDirPaths(dto.locals), ...collectDirPaths(dto.remotes)])
        setExpanded(initial)
        setData({
          kind: 'branches',
          heading: dto.isRepo ? (dto.branch ? `分支（当前：${dto.branch}）` : '分支（detached）') : '非 git 仓库',
          branches: dto,
        })
      })
      .catch(() => {
        setData({ kind: 'branches', heading: '分支获取失败' })
      })
  }

  /** 打开变更弹层：当前 workspace 的变更文件建目录树，目录默认全展开；再点 chip 收起。 */
  const openChanges = (anchor: HTMLElement): void => {
    if (data?.kind === 'changes') {
      closePopover()
      return
    }
    const initial = new Set<string>()
    for (const change of changes) {
      for (let i = 1; i < change.path.length; i++) initial.add(change.path.slice(0, i).join('/'))
    }
    setExpanded(initial)
    setAnchorEl(anchor)
    setData({
      kind: 'changes',
      heading: `变更（${changes.length} 文件 +${additions}/-${deletions}）`,
    })
  }

  /** 打开提交历史弹层：拉取最近 commit 列表，点击单条展开完整提交信息。 */
  const openCommits = (anchor: HTMLElement): void => {
    if (data?.kind === 'commits') {
      closePopover()
      return
    }
    setSelectedCommitHash(null)
    setData({ kind: 'commits', heading: '提交历史加载中…' })
    setAnchorEl(anchor)
    void api
      .gitLog(workspaceId, 50)
      .then((dto) => {
        setData({
          kind: 'commits',
          heading: dto.isRepo ? `提交历史（${dto.commits.length} 条）` : '非 git 仓库',
          commits: dto.commits,
        })
      })
      .catch(() => {
        setData({ kind: 'commits', heading: '提交历史获取失败' })
      })
  }

  return (
    <>
      <div className="wsx-git-summary">
        <div className="wsx-git-bar">
          <button
            type="button"
            className={
              'wsx-git-chip wsx-git-chip--branch' +
              (data?.kind === 'branches' ? ' wsx-git-chip--open' : '')
            }
            onClick={(event) => openBranches(event.currentTarget)}
            title={`${upstreamTitle}，点击查看分支列表`}
          >
            <span className="wsx-git-branch">{loading ? '…' : branchLabel}</span>
          </button>
          <button
            type="button"
            className={
              'wsx-git-chip' + (data?.kind === 'changes' ? ' wsx-git-chip--open' : '')
            }
            onClick={(event) => openChanges(event.currentTarget)}
            title={`${changes.length} 个文件有改动，共新增 ${additions} 行、删除 ${deletions} 行（相对上次提交），点击查看变更文件`}
          >
            {changes.length} +{additions}/-{deletions}
          </button>
          <span className="wsx-git-sync">
            <button
              type="button"
              className="wsx-git-chip wsx-git-sync-btn"
              disabled={!canPush}
              onClick={() => void useGitStore.getState().syncUpstream(api, workspaceId, 'push')}
              title={
                snapshot.upstream
                  ? `推送 ${snapshot.ahead} 个提交到 ${snapshot.upstream}`
                  : '当前分支没有上游，无法推送'
              }
            >
              ↑{snapshot.ahead}
            </button>
            <button
              type="button"
              className="wsx-git-chip wsx-git-sync-btn"
              disabled={!canPull}
              onClick={() => void useGitStore.getState().syncUpstream(api, workspaceId, 'pull')}
              title={
                snapshot.upstream
                  ? `从 ${snapshot.upstream} 拉取 ${snapshot.behind} 个提交`
                  : '当前分支没有上游，无法拉取'
              }
            >
              ↓{snapshot.behind}
            </button>
          </span>
        </div>
        {snapshot.latestCommitTitle ? (
          <button
            type="button"
            className={
              'wsx-git-commit-title' + (data?.kind === 'commits' ? ' wsx-git-commit-title--open' : '')
            }
            onClick={(event) => openCommits(event.currentTarget)}
            title={`最新提交：${snapshot.latestCommitTitle}（点击查看提交历史）`}
          >
            {snapshot.latestCommitTitle}
          </button>
        ) : null}
      </div>
      <GitPopover state={popover} onClose={closePopover} />
    </>
  )
}
