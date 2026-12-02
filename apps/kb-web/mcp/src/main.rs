use std::io::{self, BufReader};
use std::process;

use kb_mcp::run_stdio;

fn print_usage() {
    eprintln!(
        "kb-mcp — 卡片盒知识库 MCP stdio 服务器

用法:
  kb-mcp [--repo <file:///abs/path|/abs/path>]

环境变量:
  KB_REPO_URI   指定默认知识库位置（仅接受 file:///abs/path 或绝对路径）"
    );
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut repo_flag: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-h" | "--help" | "help" => {
                print_usage();
                process::exit(0);
            }
            "--repo" => {
                if i + 1 >= args.len() {
                    eprintln!("error: --repo 缺少参数");
                    process::exit(2);
                }
                repo_flag = Some(args[i + 1].clone());
                i += 2;
            }
            s if s.starts_with("--repo=") => {
                repo_flag = Some(s["--repo=".len()..].to_string());
                i += 1;
            }
            other => {
                eprintln!("error: 未知参数 {other}");
                process::exit(2);
            }
        }
    }

    let stdin = BufReader::new(io::stdin().lock());
    let stdout = io::stdout().lock();
    if let Err(err) = run_stdio(stdin, stdout, repo_flag.as_deref()) {
        eprintln!("kb-mcp stdio 错误: {err}");
        process::exit(1);
    }
}
