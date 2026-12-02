//! 版本管理：状态、分支、差异、暂存、提交、推送、拉取。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::process::Command;
use tokio::time::timeout;

use crate::error::{ResourceError, Result};
use crate::path_guard::{path_to_utf8, resolve_inside_root, resolve_root};
use crate::types::{
    GitBranchNodeDto, GitBranchNodeKind, GitBranchesDto, GitChangeDto, GitChangeKind, GitDiffDto,
    GitStatusDto,
};

const GIT_TIMEOUT: Duration = Duration::from_secs(5);
const GIT_SYNC_TIMEOUT: Duration = Duration::from_secs(60);

/// 跑一条 git 命令，失败时的错误统一是 `git_unavailable`，消息取 stderr 第一行。
async fn git(cwd: &Path, args: &[&str], timeout_dur: Duration, no_locks: bool) -> Result<String> {
    let mut cmd = Command::new("git");
    if no_locks {
        cmd.arg("--no-optional-locks");
    }
    cmd.arg("-c")
        .arg("core.quotepath=false")
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("LC_ALL", "C")
        .env("GIT_TERMINAL_PROMPT", "0");
    if std::env::var_os("GIT_SSH_COMMAND").is_none() {
        cmd.env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes");
    }
    let fail = |msg: String| ResourceError::git_unavailable(msg);
    let child = cmd
        .spawn()
        .map_err(|e| fail(if e.kind() == std::io::ErrorKind::NotFound {
            "git 命令不存在".to_string()
        } else {
            e.to_string()
        }))?;
    let output = match timeout(timeout_dur, child.wait_with_output()).await {
        Ok(res) => res.map_err(|e| fail(e.to_string()))?,
        Err(_) => return Err(fail("git 执行超时".to_string())),
    };
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(fail(
            stderr
                .lines()
                .find(|l| !l.trim().is_empty())
                .unwrap_or("git 执行失败")
                .to_string(),
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn not_repo(err: &ResourceError) -> bool {
    let m = err.message.to_lowercase();
    m.contains("not a git repository") || m.contains("fatal")
}

/// 把 `git status --porcelain=v1 -z --branch` 的输出拆成（分支行, 条目记录）。
fn split_status(out: &str) -> Result<(Option<String>, Vec<String>)> {
    let mut parts: Vec<String> = out.split('\0').map(str::to_string).collect();
    let branch = if parts.first().is_some_and(|p| p.starts_with("## ")) {
        Some(parts.remove(0))
    } else {
        None
    };
    if parts.last().is_some_and(String::is_empty) {
        parts.pop();
    }
    for field in &parts {
        if field.contains('\n') {
            return Err(ResourceError::git_unavailable("porcelain 输出含换行分隔，git 版本过旧"));
        }
    }
    Ok((branch, parts))
}

/// 解析 `## main...origin/main [ahead 1, behind 2]` 这一行。
fn parse_branch_line(line: &str) -> (Option<String>, Option<String>, u32, u32) {
    let body = line.strip_prefix("## ").unwrap_or(line);
    if body == "HEAD (no branch)" {
        return (None, None, 0, 0);
    }
    if let Some(branch) = body.strip_prefix("No commits yet on ") {
        return (Some(branch.to_string()), None, 0, 0);
    }
    let Some(dots) = body.find("...") else {
        return (body.split_whitespace().next().map(str::to_string), None, 0, 0);
    };
    let (branch, rest) = (&body[..dots], &body[dots + 3..]);
    let (upstream, bracket) = match rest.find(" [") {
        Some(idx) => (&rest[..idx], Some(&rest[idx + 2..rest.len().saturating_sub(1)])),
        None => (rest, None),
    };
    let (mut ahead, mut behind) = (0, 0);
    if let Some(counts) = bracket {
        for part in counts.split(',') {
            if let Some(n) = part.trim().strip_prefix("ahead ") {
                ahead = n.parse().unwrap_or(0);
            } else if let Some(n) = part.trim().strip_prefix("behind ") {
                behind = n.parse().unwrap_or(0);
            }
        }
    }
    (Some(branch.to_string()), Some(upstream.to_string()), ahead, behind)
}

fn repo_segments(path: &str) -> Result<Vec<String>> {
    let segs: Vec<String> = path.split('/').map(str::to_string).collect();
    for seg in &segs {
        if seg.is_empty() || seg == "." || seg == ".." || seg.contains(['/', '\\', '\0']) {
            return Err(ResourceError::git_unavailable(format!("git 返回了非法路径段：{seg:?}")));
        }
    }
    Ok(segs)
}

/// 解析 porcelain 条目：`XY path`，重命名/拷贝多一条旧路径记录，`?? dir/` 是未跟踪目录。
fn parse_changes(fields: &[String]) -> Result<Vec<GitChangeDto>> {
    let mut changes = Vec::new();
    let mut i = 0;
    while i < fields.len() {
        let field = &fields[i];
        let bytes = field.as_bytes();
        if bytes.len() < 4 || bytes[2] != b' ' {
            i += 1;
            continue;
        }
        let (index, worktree) = (bytes[0] as char, bytes[1] as char);
        let repo_path = &field[3..];
        if index == 'R' || index == 'C' {
            i += 1;
        }
        let is_dir = index == '?' && worktree == '?' && repo_path.ends_with('/');
        let normalized = repo_path.strip_suffix('/').unwrap_or(repo_path);
        changes.push(GitChangeDto {
            path: repo_segments(normalized)?,
            index: index.to_string(),
            worktree: worktree.to_string(),
            kind: if is_dir { GitChangeKind::Dir } else { GitChangeKind::File },
        });
        i += 1;
    }
    Ok(changes)
}

/// 把仓库根下的路径换算成 workspace 根下的段，不在 workspace 内的变更丢弃。
fn map_changes(real_root: &Path, repo_root: &Path, changes: Vec<GitChangeDto>) -> Result<Vec<GitChangeDto>> {
    let mut mapped = Vec::new();
    for change in changes {
        let mut abs = repo_root.to_path_buf();
        for seg in &change.path {
            abs.push(seg);
        }
        let Ok(rel) = abs.strip_prefix(real_root) else {
            continue;
        };
        if rel.as_os_str().is_empty() {
            continue;
        }
        let segs: Vec<String> = rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect();
        mapped.push(GitChangeDto {
            path: repo_segments(&segs.join("/"))?,
            ..change
        });
    }
    Ok(mapped)
}

/// 每行 `增加\t删除\t路径`，二进制文件是 `-\t-` 不计。
fn numstat_totals(numstat: &str) -> (u32, u32) {
    let (mut additions, mut deletions) = (0u32, 0u32);
    for line in numstat.lines() {
        let mut parts = line.split('\t');
        let (Some(a), Some(d), Some(_)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        additions = additions.saturating_add(a.parse().unwrap_or(0));
        deletions = deletions.saturating_add(d.parse().unwrap_or(0));
    }
    (additions, deletions)
}

/// 当前分支与上游信息。不是仓库、detached 或无上游时返回 `git_unavailable`。
async fn head_info(real_root: &Path) -> Result<(Option<String>, Option<String>)> {
    let status = git(real_root, &["status", "--porcelain=v1", "-z", "--branch"], GIT_TIMEOUT, true).await?;
    let (branch_line, _) = split_status(&status)?;
    let (branch, upstream, _, _) = parse_branch_line(branch_line.as_deref().unwrap_or(""));
    match (branch, upstream) {
        (Some(b), Some(u)) => Ok((Some(b), Some(u))),
        (None, _) => Err(ResourceError::git_unavailable("detached HEAD 无法同步")),
        (_, None) => Err(ResourceError::git_unavailable("当前分支没有上游，无法同步")),
    }
}

pub async fn git_status(root: &str) -> Result<GitStatusDto> {
    let real_root = resolve_root(root)?;
    // 四条命令互不依赖，一起发：status 与 rev-parse 判定是否仓库，numstat 与 log 只是补充信息
    let pathspec = path_to_utf8(&real_root);
    let numstat_args = ["diff", "HEAD", "--numstat", "--", pathspec.as_str()];
    let status_f = git(&real_root, &["status", "--porcelain=v1", "-z", "--branch"], GIT_TIMEOUT, true);
    let toplevel_f = git(&real_root, &["rev-parse", "--show-toplevel"], GIT_TIMEOUT, true);
    let numstat_f = git(&real_root, &numstat_args, GIT_TIMEOUT, true);
    let log_f = git(&real_root, &["log", "-1", "--format=%s"], GIT_TIMEOUT, true);
    let (status, toplevel, numstat, log) = tokio::join!(status_f, toplevel_f, numstat_f, log_f);
    let pair = status.and_then(|s| toplevel.map(|t| (s, t)));
    let (status, toplevel) = match pair {
        Ok(v) => v,
        Err(e) => return if not_repo(&e) { Ok(GitStatusDto::default()) } else { Err(e) },
    };
    let toplevel = toplevel.trim().to_string();
    let (branch_line, fields) = split_status(&status)?;
    let (branch, upstream, ahead, behind) = parse_branch_line(branch_line.as_deref().unwrap_or(""));
    let (additions, deletions) = numstat_totals(numstat.as_deref().unwrap_or_default());
    Ok(GitStatusDto {
        is_repo: true,
        root: Some(toplevel.clone()),
        branch,
        upstream,
        ahead,
        behind,
        latest_commit_title: log.ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        changes: map_changes(&real_root, Path::new(&toplevel), parse_changes(&fields)?)?,
        additions,
        deletions,
    })
}

struct BranchRef {
    short_name: String,
    hash: String,
    upstream: String,
    current: bool,
}

/// 把 `a/b/c` 这样的分支名按 `/` 折叠成目录树，目录在前、分支在后，各自按名排序。
fn build_branch_tree(refs: Vec<BranchRef>) -> Vec<GitBranchNodeDto> {
    #[derive(Default)]
    struct Bucket {
        dirs: BTreeMap<String, Bucket>,
        leaves: Vec<GitBranchNodeDto>,
    }
    fn insert<'a>(bucket: &mut Bucket, parts: &[&'a str], r: &'a BranchRef) {
        if let Some((head, tail @ [..])) = parts.split_first() {
            if tail.is_empty() {
                bucket.leaves.push(GitBranchNodeDto {
                    name: head.to_string(),
                    kind: GitBranchNodeKind::Branch,
                    hash: Some(r.hash.clone()),
                    current: Some(r.current),
                    upstream: (!r.upstream.is_empty()).then_some(r.upstream.clone()),
                    children: None,
                });
                return;
            }
            insert(bucket.dirs.entry(head.to_string()).or_default(), tail, r);
        }
    }
    fn into_nodes(bucket: Bucket) -> Vec<GitBranchNodeDto> {
        let mut out: Vec<_> = bucket
            .dirs
            .into_iter()
            .map(|(name, sub)| GitBranchNodeDto {
                name,
                kind: GitBranchNodeKind::Dir,
                hash: None,
                current: None,
                upstream: None,
                children: Some(into_nodes(sub)),
            })
            .collect();
        let mut leaves = bucket.leaves;
        leaves.sort_by(|a, b| a.name.cmp(&b.name));
        out.extend(leaves);
        out
    }
    let mut root = Bucket::default();
    for r in &refs {
        let parts: Vec<&str> = r.short_name.split('/').collect();
        insert(&mut root, &parts, r);
    }
    into_nodes(root)
}

pub async fn git_branches(root: &str) -> Result<GitBranchesDto> {
    let real_root = resolve_root(root)?;
    let status_f = git(&real_root, &["status", "--porcelain=v1", "-z", "--branch"], GIT_TIMEOUT, true);
    let refs_f = git(
        &real_root,
        &["for-each-ref", "--format=%(refname)|%(objectname:short)|%(upstream:short)|%(HEAD)", "refs/heads", "refs/remotes"],
        GIT_TIMEOUT,
        true,
    );
    let (status, refs) = tokio::join!(status_f, refs_f);
    let (status, refs) = match status.and_then(|s| refs.map(|r| (s, r))) {
        Ok(v) => v,
        Err(e) => return if not_repo(&e) { Ok(GitBranchesDto::default()) } else { Err(e) },
    };
    let (branch_line, _) = split_status(&status)?;
    let branch = parse_branch_line(branch_line.as_deref().unwrap_or("")).0;
    let (mut locals, mut remotes) = (Vec::new(), Vec::new());
    for line in refs.lines() {
        let mut parts = line.splitn(4, '|');
        let (Some(refname), hash, upstream, head) = (
            parts.next(),
            parts.next().unwrap_or("").to_string(),
            parts.next().unwrap_or("").to_string(),
            parts.next().unwrap_or("").trim() == "*",
        ) else {
            continue;
        };
        let r = |short: &str| BranchRef {
            short_name: short.to_string(),
            hash: hash.clone(),
            upstream: upstream.clone(),
            current: head,
        };
        if let Some(short) = refname.strip_prefix("refs/heads/") {
            locals.push(r(short));
        } else if let Some(short) = refname.strip_prefix("refs/remotes/") {
            if short != "HEAD" && !short.ends_with("/HEAD") {
                remotes.push(r(short));
            }
        }
    }
    Ok(GitBranchesDto {
        is_repo: true,
        branch,
        locals: build_branch_tree(locals),
        remotes: build_branch_tree(remotes),
    })
}

pub async fn git_push(root: &str) -> Result<()> {
    let real_root = resolve_root(root)?;
    head_info(&real_root).await?;
    git(&real_root, &["push"], GIT_SYNC_TIMEOUT, false).await?;
    Ok(())
}

pub async fn git_pull(root: &str) -> Result<()> {
    let real_root = resolve_root(root)?;
    head_info(&real_root).await?;
    git(&real_root, &["pull", "--ff-only"], GIT_SYNC_TIMEOUT, false).await?;
    Ok(())
}

/// workspace 内一段路径相对 workspace 根的 pathspec（git 在 workspace 根下跑）。
fn repo_pathspec(root: &str, segments: &[String], empty: &str) -> Result<(PathBuf, String)> {
    let (real_root, abs) = resolve_inside_root(root, segments)?;
    let rel = abs
        .strip_prefix(&real_root)
        .map_err(|_| ResourceError::path_outside_root("路径越出 workspace 根目录"))?;
    let rel = path_to_utf8(rel);
    Ok((real_root, if rel.is_empty() { empty.to_string() } else { rel }))
}

pub async fn git_diff(root: &str, segments: &[String], staged: bool) -> Result<GitDiffDto> {
    let (real_root, rel) = repo_pathspec(root, segments, "")?;
    let mut args = vec!["diff", "--no-color"];
    if staged {
        args.push("--cached");
    }
    args.push("--");
    if !rel.is_empty() {
        args.push(&rel);
    }
    let patch = git(&real_root, &args, GIT_TIMEOUT, true).await?;
    Ok(GitDiffDto {
        supported: true,
        status: if staged { "staged" } else { "unstaged" }.to_string(),
        patch,
    })
}

pub async fn git_stage(root: &str, segments: &[String]) -> Result<()> {
    let (real_root, rel) = repo_pathspec(root, segments, ".")?;
    git(&real_root, &["add", "--", &rel], GIT_TIMEOUT, false).await?;
    Ok(())
}

pub async fn git_unstage(root: &str, segments: &[String]) -> Result<()> {
    let (real_root, rel) = repo_pathspec(root, segments, ".")?;
    git(&real_root, &["restore", "--staged", "--", &rel], GIT_TIMEOUT, false).await?;
    Ok(())
}

pub async fn git_commit(root: &str, message: &str) -> Result<()> {
    if message.trim().is_empty() {
        return Err(ResourceError::bad_request("提交信息不能为空"));
    }
    let real_root = resolve_root(root)?;
    git(&real_root, &["commit", "-m", message], GIT_TIMEOUT, false).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &str) -> String {
        v.to_string()
    }

    // ---------- split_status ----------

    #[test]
    fn split_status_separates_branch_line_and_entries() {
        let out = "## main...origin/main [ahead 1]\0 M a.txt\0?? b.txt\0";
        let (branch, fields) = split_status(out).unwrap();
        assert_eq!(branch.as_deref(), Some("## main...origin/main [ahead 1]"));
        assert_eq!(fields, vec![s(" M a.txt"), s("?? b.txt")]);
    }

    #[test]
    fn split_status_without_branch_line() {
        let (branch, fields) = split_status(" M a.txt\0").unwrap();
        assert_eq!(branch, None);
        assert_eq!(fields, vec![s(" M a.txt")]);
    }

    #[test]
    fn split_status_empty_output() {
        let (branch, fields) = split_status("").unwrap();
        assert_eq!(branch, None);
        assert!(fields.is_empty());
    }

    #[test]
    fn split_status_rejects_newline_in_entry() {
        let err = split_status("## main\0 M a\nb\0").unwrap_err();
        assert_eq!(err.code.as_str(), "git_unavailable");
    }

    // ---------- parse_branch_line ----------

    #[test]
    fn branch_line_with_upstream_and_counts() {
        let r = parse_branch_line("## main...origin/main [ahead 2, behind 3]");
        assert_eq!(r, (Some(s("main")), Some(s("origin/main")), 2, 3));
    }

    #[test]
    fn branch_line_with_only_ahead_or_only_behind() {
        assert_eq!(
            parse_branch_line("## dev...origin/dev [ahead 5]"),
            (Some(s("dev")), Some(s("origin/dev")), 5, 0)
        );
        assert_eq!(
            parse_branch_line("## dev...origin/dev [behind 4]"),
            (Some(s("dev")), Some(s("origin/dev")), 0, 4)
        );
    }

    #[test]
    fn branch_line_in_sync_with_upstream() {
        assert_eq!(
            parse_branch_line("## main...origin/main"),
            (Some(s("main")), Some(s("origin/main")), 0, 0)
        );
    }

    #[test]
    fn branch_line_without_upstream() {
        assert_eq!(parse_branch_line("## feature"), (Some(s("feature")), None, 0, 0));
    }

    #[test]
    fn branch_line_detached_and_unborn() {
        assert_eq!(parse_branch_line("## HEAD (no branch)"), (None, None, 0, 0));
        assert_eq!(
            parse_branch_line("## No commits yet on main"),
            (Some(s("main")), None, 0, 0)
        );
    }

    #[test]
    fn branch_line_with_slash_in_branch_name() {
        assert_eq!(
            parse_branch_line("## feat/x...origin/feat/x [ahead 1]"),
            (Some(s("feat/x")), Some(s("origin/feat/x")), 1, 0)
        );
    }

    // ---------- repo_segments ----------

    #[test]
    fn repo_segments_splits_on_slash() {
        assert_eq!(repo_segments("a/b/c.txt").unwrap(), vec![s("a"), s("b"), s("c.txt")]);
    }

    #[test]
    fn repo_segments_rejects_illegal_segments() {
        for bad in ["", "a//b", "a/../b", "./a", "a/\\b"] {
            assert!(repo_segments(bad).is_err(), "should reject {bad:?}");
        }
    }

    // ---------- parse_changes ----------

    #[test]
    fn parse_changes_plain_entries() {
        let changes = parse_changes(&[s(" M src/a.rs"), s("A  b.txt"), s("?? c.txt")]).unwrap();
        assert_eq!(changes.len(), 3);
        assert_eq!(changes[0].path, vec![s("src"), s("a.rs")]);
        assert_eq!((changes[0].index.as_str(), changes[0].worktree.as_str()), (" ", "M"));
        assert_eq!((changes[1].index.as_str(), changes[1].worktree.as_str()), ("A", " "));
        assert_eq!(changes[2].kind, GitChangeKind::File);
    }

    #[test]
    fn parse_changes_untracked_dir_is_dir_kind() {
        let changes = parse_changes(&[s("?? newdir/")]).unwrap();
        assert_eq!(changes[0].kind, GitChangeKind::Dir);
        assert_eq!(changes[0].path, vec![s("newdir")]);
    }

    #[test]
    fn parse_changes_rename_consumes_old_path_record() {
        // porcelain -z：重命名是「R  新路径」后跟一条旧路径记录
        let changes = parse_changes(&[s("R  new.txt"), s("old.txt"), s(" M other.txt")]).unwrap();
        assert_eq!(changes.len(), 2);
        assert_eq!(changes[0].path, vec![s("new.txt")]);
        assert_eq!(changes[0].index, "R");
        assert_eq!(changes[1].path, vec![s("other.txt")]);
    }

    #[test]
    fn parse_changes_skips_malformed_records() {
        let changes = parse_changes(&[s("xx"), s(" M ok.txt")]).unwrap();
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].path, vec![s("ok.txt")]);
    }

    // ---------- map_changes ----------

    fn change(path: &[&str]) -> GitChangeDto {
        GitChangeDto {
            path: path.iter().map(|p| s(p)).collect(),
            index: s(" "),
            worktree: s("M"),
            kind: GitChangeKind::File,
        }
    }

    #[test]
    fn map_changes_rebases_paths_onto_workspace_root() {
        let mapped = map_changes(
            Path::new("/repo/sub"),
            Path::new("/repo"),
            vec![change(&["sub", "a.txt"]), change(&["sub", "d", "b.txt"])],
        )
        .unwrap();
        assert_eq!(mapped[0].path, vec![s("a.txt")]);
        assert_eq!(mapped[1].path, vec![s("d"), s("b.txt")]);
    }

    #[test]
    fn map_changes_drops_changes_outside_workspace_and_the_root_itself() {
        let mapped = map_changes(
            Path::new("/repo/sub"),
            Path::new("/repo"),
            vec![change(&["other", "x.txt"]), change(&["sub"]), change(&["sub", "keep.txt"])],
        )
        .unwrap();
        assert_eq!(mapped.len(), 1);
        assert_eq!(mapped[0].path, vec![s("keep.txt")]);
    }

    // ---------- numstat_totals ----------

    #[test]
    fn numstat_sums_additions_and_deletions() {
        assert_eq!(numstat_totals("3\t1\ta.txt\n10\t0\tb.txt\n"), (13, 1));
    }

    #[test]
    fn numstat_ignores_binary_and_malformed_lines() {
        assert_eq!(numstat_totals("-\t-\tbin.png\n2\t2\ta.txt\ngarbage\n"), (2, 2));
        assert_eq!(numstat_totals(""), (0, 0));
    }

    // ---------- build_branch_tree ----------

    fn branch(name: &str, current: bool) -> BranchRef {
        BranchRef {
            short_name: s(name),
            hash: s("abc1234"),
            upstream: String::new(),
            current,
        }
    }

    #[test]
    fn branch_tree_folds_slashes_into_directories_dirs_first() {
        let tree = build_branch_tree(vec![
            branch("main", true),
            branch("feat/b", false),
            branch("feat/a", false),
            branch("zeta", false),
        ]);
        let names: Vec<_> = tree.iter().map(|n| (n.name.as_str(), n.kind)).collect();
        assert_eq!(
            names,
            vec![
                ("feat", GitBranchNodeKind::Dir),
                ("main", GitBranchNodeKind::Branch),
                ("zeta", GitBranchNodeKind::Branch)
            ]
        );
        let children = tree[0].children.as_ref().unwrap();
        assert_eq!(children.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), vec!["a", "b"]);
        assert_eq!(tree[1].current, Some(true));
        assert_eq!(tree[1].upstream, None);
    }

    #[test]
    fn branch_tree_nests_multiple_levels_and_keeps_upstream() {
        let mut r = branch("a/b/c", false);
        r.upstream = s("origin/a/b/c");
        let tree = build_branch_tree(vec![r]);
        let leaf = &tree[0].children.as_ref().unwrap()[0].children.as_ref().unwrap()[0];
        assert_eq!(leaf.name, "c");
        assert_eq!(leaf.upstream.as_deref(), Some("origin/a/b/c"));
    }

    #[test]
    fn branch_tree_empty_input() {
        assert!(build_branch_tree(Vec::new()).is_empty());
    }

    // ---------- not_repo ----------

    #[test]
    fn not_repo_recognizes_git_message() {
        let e = ResourceError::git_unavailable("fatal: not a git repository (or any of the parent directories): .git");
        assert!(not_repo(&e));
    }

    // ---------- 真实仓库（需要本机 git） ----------

    fn run(dir: &Path, args: &[&str]) {
        let ok = std::process::Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"])
            .args(args)
            .current_dir(dir)
            .status()
            .unwrap()
            .success();
        assert!(ok, "git {args:?} failed");
    }

    fn temp_repo(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ursi-git-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        run(&dir, &["init", "-q", "-b", "main"]);
        // 让仓库自带身份，不依赖运行环境的全局配置
        run(&dir, &["config", "user.name", "t"]);
        run(&dir, &["config", "user.email", "t@t"]);
        run(&dir, &["config", "commit.gpgsign", "false"]);
        dir
    }

    #[tokio::test]
    async fn status_outside_repo_is_empty_not_error() {
        let dir = std::env::temp_dir().join(format!("ursi-git-norepo-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // 父目录若恰好在某个仓库里，这个用例没有意义，直接跳过
        if git(&dir, &["rev-parse", "--show-toplevel"], GIT_TIMEOUT, true).await.is_ok() {
            return;
        }
        let st = git_status(dir.to_str().unwrap()).await.unwrap();
        assert!(!st.is_repo);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn stage_commit_and_status_roundtrip() {
        let dir = temp_repo("roundtrip");
        let root = dir.to_str().unwrap();
        std::fs::write(dir.join("a.txt"), "hello\n").unwrap();

        let st = git_status(root).await.unwrap();
        assert!(st.is_repo);
        assert_eq!(st.branch.as_deref(), Some("main"));
        assert_eq!(st.changes.len(), 1);

        git_stage(root, &[s("a.txt")]).await.unwrap();
        let st = git_status(root).await.unwrap();
        assert_eq!(st.changes[0].index, "A");

        let diff = git_diff(root, &[], true).await.unwrap();
        assert!(diff.patch.contains("+hello"));

        git_commit(root, "first").await.unwrap();

        let st = git_status(root).await.unwrap();
        assert!(st.changes.is_empty());
        assert_eq!(st.latest_commit_title.as_deref(), Some("first"));

        let br = git_branches(root).await.unwrap();
        assert!(br.is_repo);
        assert_eq!(br.branch.as_deref(), Some("main"));
        assert_eq!(br.locals[0].name, "main");

        // 取消暂存：要有 HEAD 才能 restore，所以放在首次提交之后
        std::fs::write(dir.join("a.txt"), "hello\nworld\n").unwrap();
        git_stage(root, &[s("a.txt")]).await.unwrap();
        assert_eq!(git_status(root).await.unwrap().changes[0].index, "M");
        git_unstage(root, &[s("a.txt")]).await.unwrap();
        let st = git_status(root).await.unwrap();
        assert_eq!((st.changes[0].index.as_str(), st.changes[0].worktree.as_str()), (" ", "M"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn commit_rejects_blank_message() {
        let dir = temp_repo("blank");
        let err = git_commit(dir.to_str().unwrap(), "   ").await.unwrap_err();
        assert_eq!(err.code.as_str(), "bad_request");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn push_without_upstream_fails_fast() {
        let dir = temp_repo("noupstream");
        let root = dir.to_str().unwrap();
        std::fs::write(dir.join("a.txt"), "x\n").unwrap();
        run(&dir, &["add", "."]);
        run(&dir, &["commit", "-q", "-m", "c"]);
        let err = git_push(root).await.unwrap_err();
        assert_eq!(err.code.as_str(), "git_unavailable");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
