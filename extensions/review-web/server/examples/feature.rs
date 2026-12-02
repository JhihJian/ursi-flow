//! 功能层面的性能指标：在真实语料上，用户做的三个动作各要多久。
//!
//! REVIEW_CORPUS=~/.pi/agent/sessions cargo run -p review-web-server --release --example feature
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use review_web_server::{day_bounds, get_session, list_days, list_sessions, Catalog};

fn peak_kb() -> u64 {
    let s = std::fs::read_to_string("/proc/self/status").unwrap();
    s.lines().find(|l| l.starts_with("VmHWM")).unwrap().split_whitespace().nth(1).unwrap().parse().unwrap()
}

fn med(mut f: impl FnMut() -> Duration) -> Duration {
    let mut v = vec![];
    for _ in 0..5 {
        v.push(f());
    }
    v.sort();
    v[2]
}

fn id_of(path: &Path) -> String {
    path.file_name().unwrap().to_string_lossy().split('_').nth(1).unwrap_or("").trim_end_matches(".jsonl").to_string()
}

fn main() {
    if let Ok(child) = std::env::var("FEATURE_CHILD") {
        child_main(&child);
        return;
    }
    let root = std::env::var("REVIEW_CORPUS").expect("REVIEW_CORPUS");
    let tz: chrono_tz::Tz = "Asia/Shanghai".parse().unwrap();
    let cat = Catalog::new(&root);

    // ---- 功能 1：打开日历 ----
    // 冷态 = refresh（scan_root 读全部头尾）+ days（纯内存分桶）。用户打开日历看到的是两者之和。
    let t = Instant::now();
    let files = cat.refresh().unwrap();
    let days = list_days(&cat, tz).unwrap();
    let cold_days = t.elapsed();
    let hot_days = med(|| {
        let t = Instant::now();
        list_days(&cat, tz).unwrap();
        t.elapsed()
    });
    if std::env::args().any(|a| a == "--list-days") {
        for d in &days {
            println!("DAY {} {}", d.day, d.sessions);
        }
        return;
    }
    println!("语料：{files} 个 pi 文件，{} 天有活动", days.len());
    println!();
    println!("功能                        冷（首次）   热（再次）   规模");
    println!("{:<26} {:>10.1?} {:>11.1?}   {} 个文件首尾读，{} 天", "打开日历 /api/days", cold_days, hot_days, files, days.len());

    // ---- 功能 2：选一天 ----
    let mut by_count: Vec<(usize, &str)> = days.iter().map(|d| (d.sessions, d.day.as_str())).collect();
    by_count.sort();
    let quiet = by_count[by_count.len() / 10].1;
    let median = by_count[by_count.len() / 2].1;
    let busiest = by_count.last().unwrap().1;
    println!();
    // 「对话最多」按 LLM 请求数排：这是耗时的真实自变量，会话数与字节数都不是。
    let mut by_requests: Vec<(u64, String)> = vec![];
    for d in &days {
        let day = d.day.as_str();
        let (s, e) = day_bounds(day, tz).unwrap();
        let paths = cat.candidates_for_day(day, s, e).unwrap();
        let requests: u64 = paths.iter().map(|p| cat.extract(p).map(|x| x.llm.requests).unwrap_or(0)).sum();
        by_requests.push((requests, day.to_string()));
    }
    by_requests.sort();
    let chattiest = by_requests.last().unwrap().1.clone();
    let mut seen = std::collections::HashSet::new();
    for (label, day) in [("清闲", quiet), ("中位", median), ("会话最多", busiest), ("对话最多", chattiest.as_str())] {
        if !seen.insert(day) { continue }
        let (s, e) = day_bounds(day, tz).unwrap();
        let paths = cat.candidates_for_day(day, s, e).unwrap();
        let bytes: u64 = paths.iter().map(|c| std::fs::metadata(c.path()).map(|m| m.len()).unwrap_or(0)).sum();
        let t = Instant::now();
        let before = peak_kb();
        let list = list_sessions(&cat, day, tz).unwrap();
        let n = list.len();
        let requests: u64 = list.iter().map(|x| x.llm.requests).sum();
        let cold = t.elapsed();
        let peak = peak_kb().saturating_sub(before);
        let hot = med(|| {
            let t = Instant::now();
            list_sessions(&cat, day, tz).unwrap();
            t.elapsed()
        });
        println!(
            "{:<26} {:>10.1?} {:>11.1?}   {n} 个会话 {:.0}MB {requests} 次请求 峰值+{peak}kB（{day}）",
            format!("选一天 /api/sessions {label}"), cold, hot, bytes as f64 / 1048576.0
        );
    }

    // ---- 功能 3：点开一个会话 ----
    println!();
    let (s, e) = day_bounds(busiest, tz).unwrap();
    let mut sized: Vec<(u64, PathBuf)> = cat
        .candidates_for_day(busiest, s, e)
        .unwrap()
        .into_iter()
        .map(|c| (std::fs::metadata(c.path()).map(|m| m.len()).unwrap_or(0), c.path().to_path_buf()))
        .collect();
    sized.sort();
    let picks = [("小", 0usize), ("中位", sized.len() / 2), ("大", sized.len().saturating_sub(1))];
    for (label, i) in picks {
        let Some((size, path)) = sized.get(i) else { continue };
        let id = id_of(path);
        let t = Instant::now();
        let before = peak_kb();
        let r = get_session(&cat, &id, busiest, tz, false);
        let cold = t.elapsed();
        let peak = peak_kb().saturating_sub(before);
        let hot = med(|| {
            let t = Instant::now();
            let _ = get_session(&cat, &id, busiest, tz, false);
            t.elapsed()
        });
        let d = r.unwrap();
        println!("{:<26} {:>10.1?} {:>11.1?}   {:.1}MB {} 问 {} 答 {} 次请求 峰值+{peak}kB", format!("点开会话 /api/sessions/{{id}} {label}"), cold, hot, *size as f64 / 1048576.0, d.turn_count, d.reply_count, d.extract.llm.requests);
    }
    // 全语料最大的那个文件，不管在哪天
    let mut biggest: Option<(u64, PathBuf)> = None;
    let mut all: Vec<PathBuf> = vec![];
    walk(Path::new(&root), &mut all);
    for p in all {
        if !std::fs::read(&p).map(|b| b.starts_with(b"{\"type\":\"session\"")).unwrap_or(false) {
            continue;
        }
        let size = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
        if biggest.as_ref().map(|b| size > b.0).unwrap_or(true) {
            biggest = Some((size, p));
        }
    }
    if let Some((size, path)) = biggest {
        let cand = review_web_server::Candidate::Pi { path, title: None };
        let t = Instant::now();
        let r = cat.extract(&cand);
        let cold = t.elapsed();
        let hot = med(|| {
            let t = Instant::now();
            let _ = cat.extract(&cand);
            t.elapsed()
        });
        let d = r.unwrap();
        println!("{:<26} {:>10.1?} {:>11.1?}   {:.1}MB {} 轮 {} 次请求（全语料最大）", "点开会话 巨型", cold, hot, size as f64 / 1048576.0, d.turns.len(), d.llm.requests);
    }
}

fn walk(d: &Path, o: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(d) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() {
            if p.file_name().map(|n| n != "subagents").unwrap_or(true) {
                walk(&p, o);
            }
        } else if p.extension().map(|x| x == "jsonl").unwrap_or(false) {
            o.push(p);
        }
    }
}

/// 在干净进程里测一个动作的峰值内存。父进程 VmHWM 被抬高后再测不出增量，所以每个动作单独起进程。
fn child_main(spec: &str) {
    let root = std::env::var("REVIEW_CORPUS").unwrap();
    let tz: chrono_tz::Tz = "Asia/Shanghai".parse().unwrap();
    let cat = Catalog::new(&root);
    cat.refresh().unwrap();
    // 先把所有文件的首尾读做掉，让基线包含索引本身，增量才是「选一天」的
    list_days(&cat, tz).unwrap();
    let (kind, arg) = spec.split_once(':').unwrap();
    match kind {
        "day" => {
            // 热态：第一次算冷，第二次起算热，峰值只记第一次之后的最大
            let before = peak_kb();
            let t = Instant::now();
            let n = list_sessions(&cat, arg, tz).unwrap().len();
            let cold = t.elapsed();
            let peak1 = peak_kb().saturating_sub(before);
            let hot = med(|| { let t = Instant::now(); list_sessions(&cat, arg, tz).unwrap(); t.elapsed() });
            println!("DAY {arg} {n} cold_us={} hot_us={} peak_kb={peak1}", cold.as_micros(), hot.as_micros());
        }
        "session" => {
            let path = std::path::PathBuf::from(arg);
            let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            let cand = review_web_server::Candidate::Pi { path, title: None };
            let before = peak_kb();
            let t = Instant::now();
            let d = cat.extract(&cand).unwrap();
            let cold = t.elapsed();
            let peak1 = peak_kb().saturating_sub(before);
            let hot = med(|| { let t = Instant::now(); let _ = cat.extract(&cand); t.elapsed() });
            println!("SESSION size_mb={:.1} turns={} req={} cold_us={} hot_us={} peak_kb={peak1}", size as f64 / 1048576.0, d.turns.len(), d.llm.requests, cold.as_micros(), hot.as_micros());
        }
        _ => {}
    }
}
