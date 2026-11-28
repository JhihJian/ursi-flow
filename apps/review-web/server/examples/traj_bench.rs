//! 对真实语料的最大几个文件跑索引器与尾切片，打印耗时与切片形状。
//! 用法：cargo run --release -p review-web-server --example traj_bench -- <文件>...
use std::time::Instant;
use review_core::{index as traj_index, tail_slice};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let files: Vec<String> = if args.is_empty() {
        let top: Vec<serde_json::Value> = serde_json::from_str(&std::fs::read_to_string("/tmp/top.json").unwrap()).unwrap();
        top.iter().map(|e| e["path"].as_str().unwrap().to_string()).collect()
    } else { args };
    println!("{:>7}  {:>5} {:>5}  {:>7} {:>7}  切片(512KB)", "大小", "行", "turn", "索引", "切片");
    for path in files {
        let f = std::fs::File::open(&path).unwrap();
        let m = unsafe { memmap2::Mmap::map(&f).unwrap() };
        let t = Instant::now();
        let idx = traj_index(&m).unwrap();
        let index_us = t.elapsed().as_micros();
        // 从尾向前切完整个文件，统计片数与首片大小
        let t = Instant::now();
        let mut slices = vec![];
        let mut before = idx.len;
        while let Some(s) = tail_slice(&idx, before, 512 * 1024) {
            before = s.start;
            let at_start = s.at_start;
            slices.push(s);
            if at_start { break }
        }
        let slice_us = t.elapsed().as_micros();
        let on = idx.lines.iter().filter(|l| l.on_branch).count();
        let off = idx.lines.len() - on;
        let first = &slices[0];
        let split_turns = slices.iter().filter(|s| s.offset_in_turn > 0).count();
        println!("{:>6.1}MB  {:>5} {:>5}  {:>5.1}ms {:>5.2}ms  首片 {:.0}KB turn {}{}，共 {} 片（{} 片劈开了 turn）{}",
            idx.len as f64 / 1048576.0, idx.lines.len(), idx.turns.len(),
            index_us as f64 / 1000.0, slice_us as f64 / 1000.0,
            (first.end - first.start) as f64 / 1024.0, first.first_turn,
            if first.offset_in_turn > 0 { format!("@行{}", first.offset_in_turn) } else { String::new() },
            slices.len(), split_turns,
            if off > 0 { format!("  分支外 {off} 行") } else { String::new() });
    }
}
