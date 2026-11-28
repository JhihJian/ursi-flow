//! 性能门禁。harness = false，自己当 runner。
//!
//! 每个用例在独立子进程里跑：峰值 RSS（VmHWM）是进程生命周期的峰值，同一进程里跑多个用例
//! 会互相污染。子进程通过 `GATE_CHILD=<用例名>` 重新执行自己，父进程收 `(耗时, 峰值)` 比对阈值。
//!
//! 阈值是绝对值，取本机实测乘 1.5 倍宽松系数。用例彼此独立：改切行只跑 `split_*`，改解析只跑
//! `typed_*`。`GATE_ONLY=split,branch` 指定子集，逗号分隔，前缀匹配。
//!
//! 两种测法分开，不能混：
//! - 热态算法成本（默认）：合成文件放 tmpfs，父进程先 mmap 预热一遍，子进程测的是纯 CPU。
//!   这是开发者日常要守的指标。
//! - 冷 IO 成本（`cold_*`）：不预热，测 mmap 首次触碰的缺页。这是内核与存储的固有成本，
//!   只记录不门禁（阈值放宽到 10 倍），用来发现「把 mmap 换成了 read」这类选型回退。
//!
//! 超大文件用合成生成，不依赖真实语料。生成一次缓存在 tmpfs，用例间复用。

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const MB: usize = 1024 * 1024;
/// 阈值宽松系数。本机实测乘这个数，留出 CI 机器抖动的余量。
const SLACK: f64 = 1.5;

struct Case {
    name: &'static str,
    body: fn(&Ctx) -> Result<String, String>,
    /// 是否预热合成文件。默认预热，`cold_*` 不预热。
    cold: bool,
    limits: Limits,
}

/// 阈值由基线推导：`实测 × SLACK`。基线写在代码里，读代码就能看到三者。
#[derive(Clone, Copy)]
struct Limits {
    /// 实测基线耗时，毫秒。
    base_time_ms: u64,
    /// 实测基线峰值内存，kB。
    base_peak_kb: u64,
    /// 宽松系数。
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
}

fn main() {
    // 门禁只在 release 下有意义：debug 的优化器差异让耗时比值失真。`cargo test` 默认是 debug，
    // 直接退出不拖慢日常测试。跑门禁用 `cargo gate`。
    if cfg!(debug_assertions) {
        eprintln!("性能门禁需要 release 构建，用 `cargo gate`");
        return;
    }
    if let Ok(child) = std::env::var("GATE_CHILD") {
        run_child(&child);
        return;
    }
    let only: Vec<String> = std::env::var("GATE_ONLY").unwrap_or_default().split(',').filter(|s| !s.is_empty()).map(String::from).collect();
    // 合成文件放 tmpfs：没有磁盘 IO 与脏页回写。/dev/shm 不可用时退回普通临时目录。
    let shm = Path::new("/dev/shm");
    let base = if shm.is_dir() { shm.to_path_buf() } else { std::env::temp_dir() };
    let dir = base.join(format!("review-gate-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let ctx = Ctx { dir: dir.clone() };
    let all = cases();
    let selected: Vec<&Case> = all.iter().filter(|c| only.is_empty() || only.iter().any(|o| c.name.starts_with(o.as_str()))).collect();
    if selected.is_empty() {
        eprintln!("没有匹配的用例。可用：{}", all.iter().map(|c| c.name).collect::<Vec<_>>().join(", "));
        std::process::exit(2);
    }
    let exe = std::env::current_exe().unwrap();
    let start = Instant::now();
    let mut failed = 0;
    println!("{:<22} {:>9}  {:>10}  {:<18} {:.0}", "用例", "耗时", "峰值内存", "上限(耗时/内存)", "结果");
    for case in &selected {
        if !case.cold {
            // 预热：父进程 mmap 并扫一遍，子进程再测时页已经在进程的页表里。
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
        let mut why = vec![];
        let max_time = case.limits.max_time();
        let max_peak = case.limits.max_peak();
        if t > max_time {
                why.push(format!("耗时 {t:.2?} > {max_time:.0?}"));
        }
        if peak_kb > max_peak {
                why.push(format!("峰值 {peak_kb}kB > {max_peak}kB"));
        }
        let limit_str = format!("{:.0?}/{}kB", max_time, max_peak);
        let ok = why.is_empty();
        println!("{:<22} {:>9.2?}  {:>8}kB  {:<18} {} {}", case.name, t, peak_kb, limit_str, if ok { "通过" } else { "不通过" }, if ok { detail } else { why.join("; ") });
        if !ok {
            failed += 1;
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
    println!("门禁耗时 {:.1?}", start.elapsed());
    if failed > 0 {
        eprintln!("{failed} 个用例不通过");
        std::process::exit(1);
    }
}

/// 预热：把用例要用的合成文件生成好，并 mmap 扫一遍。子进程继承的是热的 page cache。
fn warm(case: &Case, ctx: &Ctx) -> Result<(), String> {
    // 用例名里编码了它要的文件；这里简单地按用例名映射。
    let need = match case.name {
        "split_1g" | "extract_1g" | "time_range_1g" | "cold_mmap_1g" => Some((1000, 1024)),
        "classify_100k" | "branch_100k" | "split_100k" => Some((33_334, 1)),
        "typed_10k" => Some((10_000, 0)),
        "extract_64mb_line" | "cold_mmap_64mb_line" => Some((1, 65_536)),
        _ => None,
    };
    let Some((turns, kb)) = need else { return Ok(()) };
    let p = synth(&ctx.dir, turns, kb)?;
    let m = mmap(&p)?;
    // 扫一遍让页进 page cache。只读不改，不会产生脏页。
    let mut sum = 0u8;
    for chunk in m.chunks(4096) {
        sum = sum.wrapping_add(chunk[0]);
    }
    std::hint::black_box(sum);
    Ok(())
}

fn run_child(name: &str) {
    let dir = std::env::var("GATE_DIR").map(PathBuf::from).unwrap_or_else(|_| std::env::temp_dir());
    let ctx = Ctx { dir };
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

/// 峰值 RSS，kB。Linux 的 /proc/self/status VmHWM，内核维护。
fn peak_kb() -> u64 {
    let s = std::fs::read_to_string("/proc/self/status").expect("/proc/self/status");
    let l = s.lines().find(|l| l.starts_with("VmHWM")).unwrap();
    l.split_whitespace().nth(1).unwrap().parse().unwrap()
}

// ---------- 合成会话 ----------

/// 合成 pi 会话：每轮一条 user、一条 assistant（带一个 toolCall）、一条 toolResult。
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

fn mmap(path: &Path) -> Result<memmap2::Mmap, String> {
    let f = std::fs::File::open(path).map_err(|e| e.to_string())?;
    unsafe { memmap2::Mmap::map(&f).map_err(|e| e.to_string()) }
}

// ---------- 用例 ----------
//
// 阈值来自 2026-11-28 本机实测（16 核，NVMe，Linux 7.0）乘 SLACK。改解析器后如果某个用例
// 超了，先看它测的是哪一层：名字就是层。
//
// 峰值内存的构成要说清楚：mmap 扫过的页全部计入 RSS，所以凡是扫全文件的用例，峰值约等于
// 文件大小（1GB 文件 1GB），这是 mmap 的物理事实，不是数据结构分配。数据结构本身很小：
// 10 万行的 span 向量 800KB，分支的 HashMap 与 HashSet 约 10MB。要把峰值真正降下来只有一条路：
// 分块处理，读一块处理一块释放一块。这是后续改进的靶子，门禁如实记录当前基线。
//
// 当前基线与改进空间（2026-11-28）：
// - split_100k 7.9ms：memchr 10 万行。行数多时每行一次 indexOf 调用开销累积，可改惰性迭代。
// - classify_100k 21.7ms：每行 217ns，主要是 slice 边界检查与 startsWith 链。
// - typed_10k 31ms：1 万条 assistant 行 serde 反序列化，每条 3us。
// - 内存：全部由 mmap 页主导，数据结构不到 15%。

fn cases() -> Vec<Case> {
    vec![
        // ---- 切行：只测 memchr 扫描与偏移分配 ----
        Case {
            name: "split_100k",
            body: |ctx| {
                let p = synth(&ctx.dir, 33_334, 1)?;
                let m = mmap(&p)?;
                let spans = review_core::split_lines(&m);
                Ok(format!("{} 行", spans.len()))
            },
            cold: false,
            limits: Limits::new(9, 60000),
        },
        // ---- 分类：只看每行前 256 字节 ----
        Case {
            name: "classify_100k",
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
            limits: Limits::new(24, 60000),
        },
        // ---- 分支：10 万节点回溯，HashMap 与 HashSet 是主成本 ----
        Case {
            name: "branch_100k",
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
            limits: Limits::new(72, 72000),
        },
        // ---- typed 反序列化：1 万条 assistant 行，每条带 text 与 toolCall ----
        Case {
            name: "typed_10k",
            body: |ctx| {
                let p = synth(&ctx.dir, 10_000, 0)?;
                let m = mmap(&p)?;
                let out = review_core::extract(&m);
                Ok(format!("{} 次请求", out.llm.requests))
            },
            cold: false,
            limits: Limits::new(34, 13000),
        },
        // ---- 首尾读：必须与文件大小无关 ----
        Case {
            name: "time_range_1g",
            body: |ctx| {
                let p = synth(&ctx.dir, 1000, 1024)?;
                let m = mmap(&p)?;
                let r = review_core::time_range(&m);
                Ok(format!("{:?}", r.last_message_at.is_some()))
            },
            cold: false,
            limits: Limits::new(1, 250),
        },
        // ---- 超大单行：一条 64MB toolResult（截图 base64 的极端情况），热态 ----
        Case {
            name: "extract_64mb_line",
            body: |ctx| {
                let p = synth(&ctx.dir, 1, 65_536)?;
                let m = mmap(&p)?;
                let out = review_core::extract(&m);
                Ok(format!("{} 问 {} 答", out.prompts.len(), out.replies.len()))
            },
            cold: false,
            limits: Limits::new(9, 68000),
        },
        // ---- 冷 IO：不预热，测 mmap 首次触碰。阈值是热态的 10 倍，只防选型回退 ----
        Case {
            name: "cold_mmap_64mb_line",
            body: |ctx| {
                let p = synth(&ctx.dir, 1, 65_536)?;
                let m = mmap(&p)?;
                let out = review_core::extract(&m);
                Ok(format!("{} 问", out.prompts.len()))
            },
            cold: true,
            limits: Limits::cold(9, 68000),
        },
        Case {
            name: "cold_mmap_1g",
            body: |ctx| {
                let p = synth(&ctx.dir, 1000, 1024)?;
                let m = mmap(&p)?;
                let out = review_core::extract(&m);
                Ok(format!("{} 问", out.prompts.len()))
            },
            cold: true,
            limits: Limits::cold(115, 1030000),
        },
        // ---- 热态 1GB：切行与完整提取。峰值 1GB 是 mmap 扫全文件的固有代价，如实记录 ----
        Case {
            name: "split_1g",
            body: |ctx| {
                let p = synth(&ctx.dir, 1000, 1024)?;
                let m = mmap(&p)?;
                let spans = review_core::split_lines(&m);
                Ok(format!("{:.0}MB {} 行", m.len() as f64 / MB as f64, spans.len()))
            },
            cold: false,
            limits: Limits::new(110, 1030000),
        },
        Case {
            name: "extract_1g",
            body: |ctx| {
                let p = synth(&ctx.dir, 1000, 1024)?;
                let m = mmap(&p)?;
                let out = review_core::extract(&m);
                Ok(format!("{} 问 {} 答", out.prompts.len(), out.replies.len()))
            },
            cold: false,
            limits: Limits::new(112, 1030000),
        },
        // ---- 指纹：1000 个文件的 stat 加末 4KB 哈希 ----
        Case {
            name: "fingerprint_1k",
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
    ]
}
