//! 性能基准：分三层、两种梯度。断言线性并打印数字，改解析器必跑。
//!
//! 三层：只 mmap 不切（这里用已读入的字节代替）、mmap 加 memchr 切行、分功能解析。
//! 两种梯度：行数变多单行固定；行数固定 toolResult 单行变大。
//! 第二种梯度下需求 1 与需求 4 的耗时应几乎不变，因为 toolResult 不解码。

use std::path::Path;
use std::time::Instant;

use review_core::{extract, split_lines, time_range};

fn median(xs: &mut [u128]) -> u128 {
    xs.sort();
    xs[xs.len() / 2]
}

fn measure(mut f: impl FnMut(), times: usize) -> u128 {
    for _ in 0..2 {
        f();
    }
    let mut samples = Vec::with_capacity(times);
    for _ in 0..times {
        let t = Instant::now();
        f();
        samples.push(t.elapsed().as_micros());
    }
    median(&mut samples)
}

const HEAD: &str = r#"{"type":"session","version":3,"id":"syn","timestamp":"2026-11-20T00:00:00.000Z","cwd":"/x"}
"#;
const SYS: &str = r#"{"type":"message","id":"sys","parentId":null,"timestamp":"2026-11-20T00:00:00.100Z","message":{"role":"system","content":"","sections":{"skills":"<skills><available_skills><skill><name>a</name><location>/a/SKILL.md</location></skill></available_skills></skills>"},"timestamp":0}}
"#;

/// 合成会话：每轮一条 user、一条 assistant（带一个 toolCall）、一条 toolResult。
fn synthesize(turns: usize, user_bytes: usize, tool_bytes: usize) -> Vec<u8> {
    let mut out = String::with_capacity(turns * (user_bytes + tool_bytes + 600));
    out.push_str(HEAD);
    out.push_str(SYS);
    let mut prev = "sys".to_string();
    for i in 0..turns {
        let (u, a, t) = (format!("u{i}"), format!("a{i}"), format!("t{i}"));
        out.push_str(&format!(
            r#"{{"type":"message","id":"{u}","parentId":"{prev}","timestamp":"2026-11-20T00:00:01.000Z","message":{{"role":"user","content":[{{"type":"text","text":"{}"}}],"timestamp":1}}}}"#,
            "q".repeat(user_bytes)
        ));
        out.push('\n');
        out.push_str(&format!(
            r#"{{"type":"message","id":"{a}","parentId":"{u}","timestamp":"2026-11-20T00:00:02.000Z","message":{{"role":"assistant","content":[{{"type":"toolCall","id":"c","name":"bash","arguments":{{"command":"ls"}}}}],"usage":{{"input":100,"output":10,"cacheRead":1000,"cacheWrite":0,"totalTokens":1110,"cost":{{"total":0}}}},"timestamp":2,"durationMs":50}}}}"#
        ));
        out.push('\n');
        out.push_str(&format!(
            r#"{{"type":"message","id":"{t}","parentId":"{a}","timestamp":"2026-11-20T00:00:03.000Z","message":{{"role":"toolResult","toolCallId":"c","toolName":"bash","content":[{{"type":"text","text":"{}"}}],"timestamp":3}}}}"#,
            "r".repeat(tool_bytes)
        ));
        out.push('\n');
        prev = t;
    }
    out.into_bytes()
}

#[test]
fn gradient_b_toolresult_growth_barely_moves_extract() {
    if cfg!(debug_assertions) {
        eprintln!("基准需要 release 构建，跳过");
        return;
    }
    let small = synthesize(100, 1000, 10 * 1024);
    let large = synthesize(100, 1000, 1024 * 1024);
    let small_total = measure(|| { extract(&small); }, 7);
    let large_total = measure(|| { extract(&large); }, 7);
    // 切行是 O(字节) 的底噪，与解析无关，单独减掉。剩下的才是「解析成本」。
    let small_split = measure(|| { split_lines(&small); }, 7);
    let large_split = measure(|| { split_lines(&large); }, 7);
    let small_parse = small_total.saturating_sub(small_split);
    let large_parse = large_total.saturating_sub(large_split);
    let size_growth = large.len() as f64 / small.len() as f64;
    println!(
        "[bench B: toolResult 10KB -> 1MB] 文件 x{:.0} | 小 {:.1}MB total={}us split={}us parse={}us | 大 {:.1}MB total={}us split={}us parse={}us",
        size_growth,
        small.len() as f64 / 1048576.0, small_total, small_split, small_parse,
        large.len() as f64 / 1048576.0, large_total, large_split, large_parse,
    );
    // 解析成本：toolResult 膨胀 88 倍，解析部分最多涨 4 倍（行数没变，涨的只是行首分类的常数）。
    if small_parse > 0 {
        let parse_growth = large_parse as f64 / small_parse as f64;
        assert!(parse_growth < 4.0, "toolResult 膨胀 {size_growth:.0} 倍时解析成本涨了 {parse_growth:.1} 倍");
    }
    assert!(large_split < 20_000, "100MB 切行用了 {}us，超过 20ms", large_split);
}

#[test]
fn gradient_a_more_turns_is_linear() {
    if cfg!(debug_assertions) {
        eprintln!("基准需要 release 构建，跳过");
        return;
    }
    let few = synthesize(2000, 1000, 1000);
    let many = synthesize(20000, 1000, 1000);
    let few_ms = measure(|| { extract(&few); }, 5);
    let many_ms = measure(|| { extract(&many); }, 5);
    let growth = many_ms as f64 / few_ms as f64;
    let size_growth = many.len() as f64 / few.len() as f64;
    println!(
        "[bench A: 2000 -> 20000 turns] {:.1}MB {}us -> {:.1}MB {}us, 文件 x{:.1}, 耗时 x{:.1}",
        few.len() as f64 / 1048576.0,
        few_ms,
        many.len() as f64 / 1048576.0,
        many_ms,
        size_growth,
        growth
    );
    assert!(growth < 15.0, "行数涨 {size_growth:.1} 倍时提取耗时涨了 {growth:.1} 倍");
}

#[test]
fn layers_read_split_extract_on_real_corpus() {
    if cfg!(debug_assertions) {
        eprintln!("基准需要 release 构建，跳过");
        return;
    }
    let Ok(root) = std::env::var("REVIEW_CORPUS") else {
        eprintln!("REVIEW_CORPUS 未设置，跳过");
        return;
    };
    let mut files = vec![];
    collect(Path::new(&root), &mut files);
    let mut sized: Vec<(u64, std::path::PathBuf)> = files
        .into_iter()
        .filter_map(|p| std::fs::metadata(&p).ok().map(|m| (m.len(), p)))
        .filter(|(n, _)| *n > 0)
        .collect();
    sized.sort_by_key(|(n, _)| *n);
    let picks: Vec<&(u64, std::path::PathBuf)> = [0.5f32, 0.8, 0.9, 0.95, 0.98, 0.995, 1.0]
        .iter()
        .map(|f| &sized[((f * (sized.len() - 1) as f32) as usize).min(sized.len() - 1)])
        .collect();
    println!("sizeMB | read   | split  | time_range | extract  | decoded%");
    for (size, path) in picks {
        let t_read = measure(|| { std::fs::read(path).unwrap(); }, 5);
        let bytes = std::fs::read(path).unwrap();
        if !bytes.starts_with(b"{\"type\":\"session\"") {
            continue;
        }
        let t_split = measure(|| { split_lines(&bytes); }, 7);
        let t_range = measure(|| { time_range(&bytes); }, 7);
        let t_extract = measure(|| { extract(&bytes); }, 7);
        let decoded = decoded_share(&bytes);
        println!(
            "{:6.2} | {:5.1} | {:5.2}  | {:8.2}   | {:7.2}  | {:4.0}%",
            *size as f64 / 1048576.0,
            t_read as f64 / 1000.0,
            t_split as f64 / 1000.0,
            t_range as f64 / 1000.0,
            t_extract as f64 / 1000.0,
            decoded * 100.0
        );
    }
}

fn collect(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() {
            if p.file_name().map(|n| n != "subagents").unwrap_or(true) {
                collect(&p, out);
            }
        } else if p.extension().map(|x| x == "jsonl").unwrap_or(false) {
            out.push(p);
        }
    }
}

/// 需解码字节占比：非 toolResult 的行字节 / 总字节。
fn decoded_share(bytes: &[u8]) -> f64 {
    use review_core::{classify, Kind};
    let spans = split_lines(bytes);
    let total = bytes.len() as f64;
    let mut decoded = 0usize;
    for s in &spans {
        let line = &bytes[s.start as usize..s.end as usize];
        if classify(line) != Kind::ToolResult {
            decoded += line.len();
        }
    }
    decoded as f64 / total
}
