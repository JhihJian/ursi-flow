//! 性能门禁。harness = false，自己当 runner。
//!
//! 用例按**功能**组织，每个用例声明它覆盖的源文件。改了哪些文件，就跑覆盖那些文件的用例：
//!
//! ```sh
//! cargo gate                            # 全部
//! GATE_SINCE=main cargo gate            # 自动：git diff main 的变更文件 → 覆盖它们的用例
//! GATE_SINCE=HEAD~1 cargo gate           # 上一个提交改了什么就跑什么
//! GATE_ONLY=extract,branch cargo gate   # 手动指定，前缀匹配
//! cargo gate -- --list                  # 只列用例与它覆盖的文件
//! ```
//!
//! `files` 写的是「这个功能的行为依赖哪些文件」，不是「实现在哪个文件」。`extract` 依赖
//! `extract.rs`、`lines.rs`、`branch.rs` 三个，改任何一个都该跑它。依赖传播不另建表，就靠这一列。
//!
//! 每个用例在独立子进程里跑：峰值 RSS（VmHWM）是进程生命周期的峰值，同一进程里跑多个用例
//! 会互相污染。子进程通过 `GATE_CHILD=<用例名>` 重新执行自己，父进程收 `(耗时, 峰值)` 比对阈值。
//!
//! 阈值由基线乘系数推导，基线写在每个用例的 `Limits::new(实测毫秒, 实测kB)` 里。
//!
//! 热态与冷 IO 分开：热态用例先由父进程 mmap 预热，测纯 CPU；`cold_*` 不预热，测 mmap 首次
//! 触碰的缺页，阈值放宽 10 倍，只抓「把 mmap 换回 read」这类选型回退。
//!
//! 超大文件用合成生成，放 tmpfs，不依赖真实语料。

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const MB: usize = 1024 * 1024;
/// 热态用例的宽松系数：实测乘这个数，留出 CI 机器抖动的余量。
const SLACK: f64 = 1.5;

const LINES: &str = "core/src/lines.rs";
const BRANCH: &str = "core/src/branch.rs";
const EXTRACT: &str = "core/src/extract.rs";
const FINGERPRINT: &str = "core/src/fingerprint.rs";
const CATALOG: &str = "server/src/catalog.rs";
const CATALOG_CRATE: &str = "catalog/src/lib.rs";
const TRAJECTORY: &str = "core/src/trajectory.rs";
/// 仓库根，由 Cargo 在编译期给出：`CARGO_MANIFEST_DIR` 是 server/，往上四级。
const REPO_ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../..");
const MAIN: &str = "server/src/main.rs";

struct Case {
    name: &'static str,
    /// 一句话说清测的是哪个功能，给「改了 X 跑 Y」的输出用。
    what: &'static str,
    /// 这个功能的行为依赖哪些源文件，相对 apps/review-web。改动命中任何一个就跑本用例。
    files: &'static [&'static str],
    body: fn(&Ctx) -> Result<String, String>,
    /// 是否不预热。只有 `cold_*` 为 true。
    cold: bool,
    limits: Limits,
}

/// 阈值由基线推导：`实测 × slack`。
#[derive(Clone, Copy)]
struct Limits {
    base_time_ms: u64,
    base_peak_kb: u64,
    slack: f64,
}

impl Limits {
    const fn new(time_ms: u64, peak_kb: u64) -> Self {
        Limits { base_time_ms: time_ms, base_peak_kb: peak_kb, slack: SLACK }
    }
    /// 冷 IO 用例：缺页是内核固有成本，只抓选型回退，阈值放宽 10 倍。
    const fn cold(time_ms: u64, peak_kb: u64) -> Self {
        Limits { base_time_ms: time_ms, base_peak_kb: peak_kb, slack: 10.0 }
    }
    fn max_time(&self) -> Duration {
        Duration::from_micros((self.base_time_ms as f64 * self.slack * 1000.0) as u64)
    }
    fn max_peak(&self) -> u64 {
        (self.base_peak_kb as f64 * self.slack) as u64
    }
}

struct Ctx {
    dir: PathBuf,
    /// 合成好的会话根目录，给 server 层用例用。
    corpus: PathBuf,
}

fn main() {
    if cfg!(debug_assertions) {
        eprintln!("性能门禁需要 release 构建，用 `cargo gate`");
        return;
    }
    if let Ok(child) = std::env::var("GATE_CHILD") {
        run_child(&child);
        return;
    }
    let args: Vec<String> = std::env::args().skip(1).collect();
    let all = cases();
    if args.iter().any(|a| a == "--list") {
        list(&all);
        return;
    }
    let (selected, reason) = select(&all);
    if selected.is_empty() {
        eprintln!("没有匹配的用例。{}用 `cargo gate -- --list` 看全部。", reason);
        std::process::exit(2);
    }
    println!("{reason}\n");

    let shm = Path::new("/dev/shm");
    let base = if shm.is_dir() { shm.to_path_buf() } else { std::env::temp_dir() };
    let dir = base.join(format!("review-gate-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let ctx = Ctx { dir: dir.clone(), corpus: dir.join("corpus") };

    let exe = std::env::current_exe().unwrap();
    let start = Instant::now();
    let mut failed = 0;
    println!("{:<22} {:>9}  {:>10}  {:<18} {:.0}", "用例", "耗时", "峰值内存", "上限(耗时/内存)", "结果");
    for case in &selected {
        if !case.cold {
            if let Err(e) = warm(case, &ctx) {
                println!("{:<22} 预热失败: {e}", case.name);
                failed += 1;
                continue;
            }
        }
        let output = std::process::Command::new(&exe)
            .env("GATE_CHILD", case.name)
            .env("GATE_DIR", &dir)
            .output()
            .expect("spawn child");
        let stdout = String::from_utf8_lossy(&output.stdout).to_string();
        let stderr = String::from_utf8_lossy(&output.stderr).to_string();
        let Some(line) = stdout.lines().rev().find(|l| l.starts_with("GATE_RESULT ")) else {
            println!("{:<22} 子进程失败: {e}", case.name, e = stderr.trim());
            failed += 1;
            continue;
        };
        let mut it = line.split_whitespace().skip(1);
        let micros: u128 = it.next().unwrap().parse().unwrap();
        let peak_kb: u64 = it.next().unwrap().parse().unwrap();
        let detail: String = it.collect::<Vec<_>>().join(" ");
        let t = Duration::from_micros(micros as u64);
        let max_time = case.limits.max_time();
        let max_peak = case.limits.max_peak();
        let mut why = vec![];
        if t > max_time {
            why.push(format!("耗时 {t:.2?} > {max_time:.0?}"));
        }
        if peak_kb > max_peak {
            why.push(format!("峰值 {peak_kb}kB > {max_peak}kB"));
        }
        println!(
            "{:<22} {:>9.2?}  {:>8}kB  {:<18} {} {}",
            case.name,
            t,
            peak_kb,
            format!("{:.0?}/{}kB", max_time, max_peak),
            if why.is_empty() { "通过" } else { "不通过" },
            if why.is_empty() { detail } else { why.join("; ") }
        );
        if !why.is_empty() {
            failed += 1;
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
    println!("\n{} 个用例，{:.1?}", selected.len(), start.elapsed());
    if failed > 0 {
        eprintln!("{failed} 个用例不通过");
        std::process::exit(1);
    }
}

/// 选用例。优先级：`GATE_ONLY` 手动指定 > `GATE_SINCE` 按变更文件自动 > 全部。
fn select(all: &[Case]) -> (Vec<&Case>, String) {
    if let Ok(only) = std::env::var("GATE_ONLY") {
        let prefixes: Vec<String> = only.split(',').filter(|s| !s.is_empty()).map(String::from).collect();
        let picked: Vec<&Case> = all.iter().filter(|c| prefixes.iter().any(|p| c.name.starts_with(p.as_str()))).collect();
        return (picked, format!("GATE_ONLY={only}"));
    }
    if let Ok(since) = std::env::var("GATE_SINCE") {
        let changed = changed_files(&since);
        if changed.is_empty() {
            return (vec![], format!("GATE_SINCE={since} 没有变更文件。"));
        }
        // core/src/lib.rs 是导出层，它变了所有下游都可能变，直接跑全部。
        let all_downstream = changed.iter().any(|f| f.ends_with("src/lib.rs"));
        let picked: Vec<&Case> = if all_downstream {
            all.iter().collect()
        } else {
            all.iter().filter(|c| c.files.iter().any(|f| changed.iter().any(|x| x == *f))).collect()
        };
        let mut lines = vec![format!("GATE_SINCE={since} 变更 {} 个文件：", changed.len())];
        if all_downstream {
            lines.push(format!("  {} 变了，跑全部 {} 个用例。", changed.iter().find(|f| f.ends_with("src/lib.rs")).unwrap(), picked.len()));
            return (picked, lines.join("\n"));
        }
        for f in &changed {
            let who: Vec<&str> = picked.iter().filter(|c| c.files.contains(&f.as_str())).map(|c| c.name).collect();
            lines.push(format!("  {f} → {}", if who.is_empty() { "(无门禁用例)".to_string() } else { who.join(", ") }));
        }
        return (picked, lines.join("\n"));
    }
    (all.iter().collect(), "跑全部用例。".to_string())
}

/// 相对 `<since>` 的变更文件：已跟踪的看 `git diff`，未跟踪的看 `git ls-files --others`。
/// 只留本包内的 `.rs`，路径相对本包。
fn changed_files(since: &str) -> Vec<String> {
    let prefix = "apps/review-web/";
    let run = |args: &[&str]| -> Vec<String> {
        // cargo test 的 cwd 是 crate 目录，git 从子目录跑时路径相对子目录。
        // 用 -C 让 git 在仓库根跑，输出才是仓库根相对路径。
        let mut full = vec!["-C", REPO_ROOT];
        full.extend_from_slice(args);
        let out = std::process::Command::new("git").args(&full).output().expect("git");
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|l| l.strip_prefix(prefix))
            .filter(|l| l.ends_with(".rs"))
            // 测试文件本身不是任何功能的行为依赖，改它跑全部即可。
            .filter(|l| !l.contains("/tests/"))
            .map(String::from)
            .collect()
    };
    let mut files = run(&["diff", "--name-only", since]);
    for f in run(&["ls-files", "--others", "--exclude-standard"]) {
        if !files.contains(&f) {
            files.push(f);
        }
    }
    files.sort();
    files
}

fn list(all: &[Case]) {
    println!("用例                   功能                          覆盖的文件");
    for c in all {
        println!("{:<22} {:<30} {}", c.name, c.what, c.files.join(", "));
    }
    println!("\n改动 → 用例：GATE_SINCE=<ref> cargo gate 自动按变更文件选。");
}

/// 预热：把用例要用的合成文件生成好，并 mmap 扫一遍。子进程继承的是热的 page cache。
fn warm(case: &Case, ctx: &Ctx) -> Result<(), String> {
    let need = match case.name {
        "split_1g" | "extract_1g" | "time_range_1g" | "cold_mmap_1g" => Some((1000, 1024)),
        "classify_100k" | "branch_100k" | "id_parent_100k" | "split_100k" => Some((33_334, 1)),
        "typed_10k" | "skills_10k" => Some((10_000, 0)),
        "extract_64mb_line" | "cold_mmap_64mb_line" => Some((1, 65_536)),
        "index_refresh_1k" | "day_filter_1k" | "api_days_1k" | "api_sessions_1k" | "catalog_scan_1k" => {
            // server 层用例要一个有 1000 个文件的会话根目录
            ensure_corpus(ctx)?;
            return Ok(());
        }
        _ => None,
    };
    let Some((turns, kb)) = need else { return Ok(()) };
    let p = synth(&ctx.dir, turns, kb)?;
    let m = mmap(&p)?;
    let mut sum = 0u8;
    for chunk in m.chunks(4096) {
        sum = sum.wrapping_add(chunk[0]);
    }
    std::hint::black_box(sum);
    Ok(())
}

fn run_child(name: &str) {
    let dir = std::env::var("GATE_DIR").map(PathBuf::from).unwrap_or_else(|_| std::env::temp_dir());
    let ctx = Ctx { corpus: dir.join("corpus"), dir };
    let case = cases().into_iter().find(|c| c.name == name).expect("unknown case");
    let baseline = peak_kb();
    let start = Instant::now();
    let detail = match (case.body)(&ctx) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(3);
        }
    };
    let elapsed = start.elapsed();
    let peak = peak_kb().saturating_sub(baseline);
    println!("GATE_RESULT {} {} {}", elapsed.as_micros(), peak, detail);
}

fn peak_kb() -> u64 {
    let s = std::fs::read_to_string("/proc/self/status").expect("/proc/self/status");
    let l = s.lines().find(|l| l.starts_with("VmHWM")).unwrap();
    l.split_whitespace().nth(1).unwrap().parse().unwrap()
}

// ---------- 合成会话 ----------

fn synth(dir: &Path, turns: usize, tool_kb: usize) -> Result<PathBuf, String> {
    let path = dir.join(format!("synth-{turns}-{tool_kb}.jsonl"));
    if path.exists() {
        return Ok(path);
    }
    let mut out = String::with_capacity(turns * (tool_kb * 1024 + 400) + 2048);
    out.push_str("{\"type\":\"session\",\"version\":3,\"id\":\"syn\",\"timestamp\":\"2026-11-20T00:00:00.000Z\",\"cwd\":\"/syn\"}\n");
    out.push_str("{\"type\":\"message\",\"id\":\"sys\",\"parentId\":null,\"timestamp\":\"2026-11-20T00:00:00.100Z\",\"message\":{\"role\":\"system\",\"content\":\"\",\"sections\":{\"skills\":\"<skills><available_skills><skill><name>a</name><location>/a/SKILL.md</location></skill></available_skills></skills>\"}}}\n");
    let mut prev = String::from("sys");
    let blob = "r".repeat(tool_kb * 1024);
    for i in 0..turns {
        let (u, a, t) = (format!("u{i}"), format!("a{i}"), format!("t{i}"));
        out.push_str(&format!(r#"{{"type":"message","id":"{u}","parentId":"{prev}","timestamp":"2026-11-20T00:00:01.000Z","message":{{"role":"user","content":[{{"type":"text","text":"q{i}"}}]}}}}"#));
        out.push('\n');
        out.push_str(&format!(r#"{{"type":"message","id":"{a}","parentId":"{u}","timestamp":"2026-11-20T00:00:02.000Z","message":{{"role":"assistant","content":[{{"type":"toolCall","id":"c","name":"bash","arguments":{{"command":"ls"}}}}],"usage":{{"input":100,"output":10,"cacheRead":1000,"cacheWrite":0,"totalTokens":1110,"cost":{{"total":0}}}},"timestamp":2,"durationMs":50}}}}"#));
        out.push('\n');
        out.push_str(&format!(r#"{{"type":"message","id":"{t}","parentId":"{a}","timestamp":"2026-11-20T00:00:03.000Z","message":{{"role":"toolResult","toolCallId":"c","toolName":"bash","content":[{{"type":"text","text":"{blob}"}}]}}}}"#));
        out.push('\n');
        prev = t;
    }
    std::fs::write(&path, out.as_bytes()).map_err(|e| e.to_string())?;
    Ok(path)
}

/// 给 server 层用例的会话根目录：1000 个小文件，分 10 个项目目录，时间跨 10 天。
fn ensure_corpus(ctx: &Ctx) -> Result<(), String> {
    let root = &ctx.corpus;
    // 合成文件只能落在临时目录。相对路径会把上千个文件写进源码目录。
    if !root.is_absolute() {
        return Err(format!("corpus 路径必须是绝对路径：{}", root.display()));
    }
    if root.exists() {
        return Ok(());
    }
    for d in 0..10 {
        let dir = root.join(format!("--proj-{d}--"));
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    }
    for i in 0..1000 {
        let day = 10 + (i % 10);
        let dir = root.join(format!("--proj-{}--", i % 10));
        let name = format!("2026-11-{day:02}T00-00-{:02}-000Z_{i:08}-0000-7000-8000-000000000000.jsonl", i % 60);
        let path = dir.join(name);
        if path.exists() {
            continue;
        }
        // 每个文件 3 轮，首条时间按 day 偏移
        let mut out = String::from("{\"type\":\"session\",\"version\":3,\"id\":\"");
        out.push_str(&format!("{i:08}-0000-7000-8000-000000000000"));
        out.push_str("\",\"timestamp\":\"2026-11-01T00:00:00.000Z\",\"cwd\":\"/syn\"}\n");
        let mut prev = String::from("null");
        for turn in 0..3 {
            let (u, a) = (format!("u{turn}"), format!("a{turn}"));
            out.push_str(&format!(r#"{{"type":"message","id":"{u}","parentId":{prev},"timestamp":"2026-11-{day:02}T01:00:0{turn}.000Z","message":{{"role":"user","content":[{{"type":"text","text":"q"}}]}}}}"#));
            out.push('\n');
            out.push_str(&format!(r#"{{"type":"message","id":"{a}","parentId":"{u}","timestamp":"2026-11-{day:02}T01:00:0{turn}.000Z","message":{{"role":"assistant","content":[{{"type":"text","text":"r"}}],"usage":{{"input":100,"output":10,"cacheRead":1000,"cacheWrite":0,"totalTokens":1110,"cost":{{"total":0}}}},"timestamp":2,"durationMs":50}}}}"#));
            out.push('\n');
            prev = format!("\"{a}\"");
        }
        std::fs::write(&path, out.as_bytes()).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn mmap(path: &Path) -> Result<memmap2::Mmap, String> {
    let f = std::fs::File::open(path).map_err(|e| e.to_string())?;
    unsafe { memmap2::Mmap::map(&f).map_err(|e| e.to_string()) }
}

// ---------- 用例 ----------
//
// 阈值来自 2026-11-28 本机实测（16 核，NVMe，Linux 7.0，tmpfs）。
//
// 峰值内存的构成：mmap 扫过的页全部计入 RSS，扫全文件的用例峰值约等于文件大小。数据结构
// 本身很小（10 万行 span 800KB，分支 HashMap 约 10MB）。要降峰值只有分块处理，门禁如实记录。

fn cases() -> Vec<Case> {
    vec![
        // ================= core/lines.rs：切行 =================
        Case {
            name: "split_100k",
            what: "切行：10 万小行",
            files: &[LINES],
            body: |ctx| {
                let p = synth(&ctx.dir, 33_334, 1)?;
                let m = mmap(&p)?;
                let spans = review_core::split_lines(&m);
                Ok(format!("{} 行", spans.len()))
            },
            cold: false,
            limits: Limits::new(9, 60_000),
        },
        Case {
            name: "split_1g",
            what: "切行：1GB",
            files: &[LINES],
            body: |ctx| {
                let p = synth(&ctx.dir, 1000, 1024)?;
                let m = mmap(&p)?;
                let spans = review_core::split_lines(&m);
                Ok(format!("{:.0}MB {} 行", m.len() as f64 / MB as f64, spans.len()))
            },
            cold: false,
            limits: Limits::new(110, 1_030_000),
        },
        // ================= core/lines.rs：行分类 =================
        Case {
            name: "classify_100k",
            what: "行首分类：10 万行",
            files: &[LINES],
            body: |ctx| {
                let p = synth(&ctx.dir, 33_334, 1)?;
                let m = mmap(&p)?;
                let spans = review_core::split_lines(&m);
                let mut n = 0u64;
                for s in &spans {
                    if review_core::classify(&m[s.start as usize..s.end as usize]) != review_core::Kind::ToolResult {
                        n += 1;
                    }
                }
                Ok(format!("{n} 行需解码"))
            },
            cold: false,
            limits: Limits::new(24, 60_000),
        },
        // ================= core/lines.rs：id 与 parentId 提取 =================
        Case {
            name: "id_parent_100k",
            what: "id/parentId 提取：10 万行",
            files: &[LINES],
            body: |ctx| {
                let p = synth(&ctx.dir, 33_334, 1)?;
                let m = mmap(&p)?;
                let spans = review_core::split_lines(&m);
                let mut n = 0u64;
                for s in &spans {
                    let (id, _) = review_core::id_and_parent(&m[s.start as usize..s.end as usize]);
                    if id.is_some() {
                        n += 1;
                    }
                }
                Ok(format!("{n} 行有 id"))
            },
            cold: false,
            limits: Limits::new(20, 60_000),
        },
        // ================= core/branch.rs：分支选择 =================
        Case {
            name: "branch_100k",
            what: "分支回溯：10 万节点",
            files: &[BRANCH, LINES],
            body: |ctx| {
                let p = synth(&ctx.dir, 33_334, 1)?;
                let m = mmap(&p)?;
                let spans = review_core::split_lines(&m);
                let nodes: Vec<review_core::Node> = spans
                    .iter()
                    .skip(1)
                    .map(|sp| {
                        let l = &m[sp.start as usize..sp.end as usize];
                        let (id, parent_id) = review_core::id_and_parent(l);
                        review_core::Node { index: 0, id, parent_id, kind: review_core::classify(l) }
                    })
                    .collect();
                let ml = review_core::mainline(&nodes);
                Ok(format!("{} 节点 {} 在主线", nodes.len(), ml.len()))
            },
            cold: false,
            limits: Limits::new(72, 72_000),
        },
        // ================= core/extract.rs：完整提取（需求 1 到 4）=================
        Case {
            name: "typed_10k",
            what: "提取：1 万条 assistant 行",
            files: &[EXTRACT, BRANCH, LINES],
            body: |ctx| {
                let p = synth(&ctx.dir, 10_000, 0)?;
                let m = mmap(&p)?;
                let out = review_core::extract(&m);
                Ok(format!("{} 次请求", out.llm.requests))
            },
            cold: false,
            limits: Limits::new(34, 13_000),
        },
        Case {
            name: "extract_64mb_line",
            what: "提取：单行 64MB",
            files: &[EXTRACT, BRANCH, LINES],
            body: |ctx| {
                let p = synth(&ctx.dir, 1, 65_536)?;
                let m = mmap(&p)?;
                let out = review_core::extract(&m);
                Ok(format!("{} 问 {} 答", out.prompts.len(), out.replies.len()))
            },
            cold: false,
            limits: Limits::new(9, 68_000),
        },
        Case {
            name: "extract_1g",
            what: "提取：1GB",
            files: &[EXTRACT, BRANCH, LINES],
            body: |ctx| {
                let p = synth(&ctx.dir, 1000, 1024)?;
                let m = mmap(&p)?;
                let out = review_core::extract(&m);
                Ok(format!("{} 问 {} 答", out.prompts.len(), out.replies.len()))
            },
            cold: false,
            limits: Limits::new(112, 1_030_000),
        },
        // ================= core/extract.rs：首尾读（需求 0）=================
        Case {
            name: "time_range_1g",
            what: "首尾读：1GB",
            files: &[EXTRACT, LINES],
            body: |ctx| {
                let p = synth(&ctx.dir, 1000, 1024)?;
                let m = mmap(&p)?;
                let r = review_core::time_range(&m);
                Ok(format!("{:?}", r.last_message_at.is_some()))
            },
            cold: false,
            limits: Limits::new(1, 320),
        },
        // ================= core/extract.rs：skills 清单解析（需求 3）=================
        Case {
            name: "skills_10k",
            what: "skills 清单解析：1 万条 system 行",
            files: &[EXTRACT],
            body: |ctx| {
                let p = synth(&ctx.dir, 10_000, 0)?;
                let m = mmap(&p)?;
                let spans = review_core::split_lines(&m);
                let section = {
                    let l = &m[spans[1].start as usize..spans[1].end as usize];
                    let v: serde_json::Value = serde_json::from_slice(l).map_err(|e| e.to_string())?;
                    v["message"]["sections"]["skills"].as_str().unwrap_or("").to_string()
                };
                let mut n = 0;
                for _ in 0..10_000 {
                    n += review_core::parse_listed_skills(&section).len();
                }
                Ok(format!("{n} 个 skill 条目"))
            },
            cold: false,
            limits: Limits::new(6, 8_000),
        },
        // ================= catalog crate：会话清单扫描 =================
        Case {
            name: "catalog_scan_1k",
            what: "清单扫描：1000 个文件",
            files: &[CATALOG_CRATE, LINES, EXTRACT],
            body: |ctx| {
                ensure_corpus(ctx)?;
                let t = Instant::now();
                let entries = review_catalog::scan_root(&ctx.corpus).map_err(|e| e.to_string())?;
                let ms = t.elapsed().as_millis();
                Ok(format!("{} 个会话 {}ms", entries.len(), ms))
            },
            cold: false,
            limits: Limits::new(20, 2_000),
        },
        // ================= core/trajectory.rs：轨迹索引与尾切片 =================
        Case {
            name: "trajectory_index_30mb",
            what: "轨迹索引：30MB 100 个 turn",
            files: &[TRAJECTORY, BRANCH, LINES],
            body: |ctx| {
                let p = synth(&ctx.dir, 100, 300)?;
                let m = mmap(&p)?;
                let t = Instant::now();
                let idx = review_core::index(&m).ok_or("不是 pi 格式")?;
                let ms = t.elapsed().as_millis();
                if idx.turns.len() != 100 {
                    return Err(format!("turn 数不对：{}", idx.turns.len()));
                }
                Ok(format!("{} 行 {} 个 turn {}ms", idx.lines.len(), idx.turns.len(), ms))
            },
            cold: false,
            // 30MB 合成（100 turn × 300KB toolResult）：索引 30ms，内存 30MB 是 mmap 页。
            // 真实语料最大文件（30MB 3 turn）是 2ms；合成数据 turn 多 30 倍，是真实上界。
            limits: Limits::new(35, 33_000),
        },
        Case {
            name: "trajectory_index_fork",
            what: "轨迹索引：含 fork，分支外的行不进索引",
            files: &[TRAJECTORY, BRANCH],
            body: |_ctx| {
                let mut f = String::from("{\"type\":\"session\",\"version\":3,\"id\":\"s\",\"timestamp\":\"2026-11-20T00:00:00.000Z\",\"cwd\":\"/p\"}\n");
                for (i, id, parent) in [(0u32, "u1", "null"), (1, "a1", "u1"), (2, "fork", "a1"), (3, "u2", "a1"), (4, "a2", "u2")] {
                    let role = if id.starts_with('u') || id == "fork" { "user" } else { "assistant" };
                    let parent = if parent == "null" { "null".to_string() } else { format!("\"{parent}\"") };
                    f.push_str(&format!("{{\"type\":\"message\",\"id\":\"{id}\",\"parentId\":{parent},\"timestamp\":\"2026-11-20T00:00:0{i}.000Z\",\"message\":{{\"role\":\"{role}\",\"content\":[{{\"type\":\"text\",\"text\":\"x\"}}]}}}}\n", i = i + 1));
                }
                let idx = review_core::index(f.as_bytes()).ok_or("不是 pi 格式")?;
                let off: Vec<u32> = idx.lines.iter().filter(|l| !l.on_branch).map(|l| l.line).collect();
                if off != vec![3] {
                    return Err(format!("分支外的行不对：{off:?}"));
                }
                Ok(format!("{} 行，分支外 {off:?}", idx.lines.len()))
            },
            cold: false,
            limits: Limits::new(1, 300),
        },
        Case {
            name: "trajectory_slice_tail",
            what: "尾切片：30MB 按 512KB 预算切完",
            files: &[TRAJECTORY],
            body: |ctx| {
                let p = synth(&ctx.dir, 100, 300)?;
                let m = mmap(&p)?;
                let idx = review_core::index(&m).ok_or("不是 pi 格式")?;
                let t = Instant::now();
                let mut before = idx.len;
                let mut n = 0;
                let mut first_kb = 0;
                while let Some(s) = review_core::tail_slice(&idx, before, 512 * 1024) {
                    if n == 0 {
                        first_kb = (s.end - s.start) / 1024;
                    }
                    before = s.start;
                    n += 1;
                    if s.at_start {
                        break;
                    }
                }
                Ok(format!("{n} 片，首片 {first_kb}KB {}us", t.elapsed().as_micros()))
            },
            cold: false,
            limits: Limits::new(6, 33_000),
        },
        // ================= core/fingerprint.rs：文件指纹 =================
        Case {
            name: "fingerprint_1k",
            what: "文件指纹：1000 个文件",
            files: &[FINGERPRINT],
            body: |ctx| {
                let p = synth(&ctx.dir, 1, 1)?;
                let mut n = 0;
                for i in 0..1000 {
                    let q = ctx.dir.join(format!("fp-{i}.jsonl"));
                    if !q.exists() {
                        std::fs::copy(&p, &q).map_err(|e| e.to_string())?;
                    }
                    review_core::Fingerprint::of(&q).map_err(|e| e.to_string())?;
                    n += 1;
                }
                Ok(format!("{n} 个"))
            },
            cold: false,
            limits: Limits::new(22, 320),
        },
        // ================= server/src/catalog.rs：索引刷新 =================
        Case {
            name: "index_refresh_1k",
            what: "索引刷新：1000 个文件首尾读",
            files: &[CATALOG, CATALOG_CRATE, FINGERPRINT],
            body: |ctx| {
                ensure_corpus(ctx)?;
                let cat = review_web_server::Catalog::new(&ctx.corpus);
                let n = cat.refresh().map_err(|e| e.to_string())?;
                Ok(format!("{n} 个文件"))
            },
            cold: false,
            limits: Limits::new(25, 3_000),
        },
        // ================= server/src/catalog.rs：按日筛选 =================
        Case {
            name: "day_filter_1k",
            what: "按日筛选：首尾读 + 区间匹配",
            files: &[CATALOG, CATALOG_CRATE, LINES, EXTRACT, FINGERPRINT],
            body: |ctx| {
                ensure_corpus(ctx)?;
                let cat = review_web_server::Catalog::new(&ctx.corpus);
                cat.refresh().map_err(|e| e.to_string())?;
                // 第 5 天，Asia/Shanghai 的 [00:00, 次日 00:00)
                let tz: chrono_tz::Tz = "Asia/Shanghai".parse().unwrap();
                let date = chrono::NaiveDate::from_ymd_opt(2026, 11, 15).unwrap();
                use chrono::TimeZone;
                let s = tz.from_local_datetime(&date.and_hms_opt(0, 0, 0).unwrap()).single().unwrap().timestamp_millis();
                let e = tz.from_local_datetime(&(date + chrono::Duration::days(1)).and_hms_opt(0, 0, 0).unwrap()).single().unwrap().timestamp_millis();
                let hits = cat.candidates_for_day("2026-11-15", s, e).map_err(|e| e.to_string())?;
                Ok(format!("{} 个命中", hits.len()))
            },
            cold: false,
            limits: Limits::new(25, 3_000),
        },
        // ================= server/src/main.rs + catalog.rs：接口端到端 =================
        Case {
            name: "api_days_1k",
            what: "接口：GET /api/days",
            files: &[MAIN, CATALOG, CATALOG_CRATE, LINES, EXTRACT, FINGERPRINT],
            body: |ctx| {
                ensure_corpus(ctx)?;
                let cat = std::sync::Arc::new(review_web_server::Catalog::new(&ctx.corpus));
                let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| e.to_string())?;
                let days = rt.block_on(async { cat.days(chrono_tz::Asia::Shanghai) }).map_err(|e| e.to_string())?;
                Ok(format!("{} 天", days.len()))
            },
            cold: false,
            limits: Limits::new(25, 3_000),
        },
        Case {
            name: "api_sessions_1k",
            what: "接口：GET /api/sessions?day=",
            files: &[MAIN, CATALOG, CATALOG_CRATE, BRANCH, LINES, EXTRACT, FINGERPRINT],
            body: |ctx| {
                ensure_corpus(ctx)?;
                let cat = std::sync::Arc::new(review_web_server::Catalog::new(&ctx.corpus));
                let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| e.to_string())?;
                let (list, ms) = rt.block_on(async {
                    let t = Instant::now();
                    let r = review_web_server::list_sessions(&cat, "2026-11-15", chrono_tz::Asia::Shanghai);
                    (r, t.elapsed().as_millis())
                });
                let list = list.map_err(|e| e.to_string())?;
                Ok(format!("{} 个会话 {}ms", list.len(), ms))
            },
            cold: false,
            limits: Limits::new(30, 3_000),
        },
        // ================= 冷 IO：只抓「mmap 换回 read」这类选型回退 =================
        Case {
            name: "cold_mmap_64mb_line",
            what: "冷 IO：64MB 首次触碰",
            files: &[EXTRACT, LINES],
            body: |ctx| {
                let p = synth(&ctx.dir, 1, 65_536)?;
                let m = mmap(&p)?;
                let out = review_core::extract(&m);
                Ok(format!("{} 问", out.prompts.len()))
            },
            cold: true,
            limits: Limits::cold(9, 68_000),
        },
        Case {
            name: "cold_mmap_1g",
            what: "冷 IO：1GB 首次触碰",
            files: &[EXTRACT, LINES],
            body: |ctx| {
                let p = synth(&ctx.dir, 1000, 1024)?;
                let m = mmap(&p)?;
                let out = review_core::extract(&m);
                Ok(format!("{} 问", out.prompts.len()))
            },
            cold: true,
            limits: Limits::cold(115, 1_030_000),
        },
    ]
}
