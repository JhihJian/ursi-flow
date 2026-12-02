//! `ursi-agent` 的源码指纹。
//!
//! 指纹同时编进两个产物：对端 `ursi-agent`（`--version` 打印它）与本机 `.node`（`AGENT_FINGERPRINT`）。
//! 引擎握手时比对两者，不一致就重传对端 agent。所以它只能回答一个问题：**这些源码是不是同一份**。
//!
//! 为此哈希输入必须是「相对路径 + 内容」，不能含绝对路径：同一份源码在开发树、feature worktree、
//! 发布树三个目录下构建，指纹必须相同，否则每台机器产出的 agent 都会互相触发重传，而内容完全一样。
//!
//! 只哈希进 agent 产物的文件。`ssh.rs` 是控制端连远端用的，不进 agent，跳过。

use std::fs;
use std::path::{Path, PathBuf};

fn fnv1a_update(hash: &mut u64, bytes: &[u8]) {
    for &b in bytes {
        *hash ^= u64::from(b);
        *hash = hash.wrapping_mul(0x100000001b3);
    }
}

fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let entries = fs::read_dir(dir).unwrap_or_else(|e| panic!("读取目录失败 {}: {e}", dir.display()));
    for entry in entries {
        let entry = entry.unwrap_or_else(|e| panic!("遍历目录失败 {}: {e}", dir.display()));
        let path = entry.path();
        if path.is_dir() {
            collect_rs_files(&path, out);
        } else if path.extension().and_then(|e| e.to_str()) == Some("rs") {
            out.push(path);
        }
    }
}

fn main() {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut files = Vec::new();
    collect_rs_files(&manifest_dir.join("src"), &mut files);
    collect_rs_files(&manifest_dir.join("../agent/src"), &mut files);
    files.push(manifest_dir.join("Cargo.toml"));
    files.push(manifest_dir.join("../Cargo.toml"));
    files.push(manifest_dir.join("build.rs"));
    // 按相对路径排序，确保遍历顺序不随目录结构或文件系统而变。
    files.sort();

    let mut hash: u64 = 0xcbf29ce484222325;
    for path in &files {
        // ssh.rs 仅用于控制端连接远端，不影响 ursi-agent 产物内容。
        if path.file_name().and_then(|n| n.to_str()) == Some("ssh.rs") {
            continue;
        }
        println!("cargo:rerun-if-changed={}", path.display());
        // 路径只取相对 core/ 的部分，用 `/` 与正斜杠，跨平台、跨目录稳定。
        let rel = path
            .strip_prefix(manifest_dir)
            .unwrap_or_else(|_| panic!("源文件不在 core/ 下: {}", path.display()));
        let rel = rel.to_string_lossy().replace('\\', "/");
        let bytes = fs::read(path).unwrap_or_else(|e| panic!("读取源文件失败 {}: {e}", path.display()));
        fnv1a_update(&mut hash, rel.as_bytes());
        fnv1a_update(&mut hash, b"\0");
        fnv1a_update(&mut hash, &bytes);
        fnv1a_update(&mut hash, b"\0");
    }

    println!("cargo:rustc-env=URSI_AGENT_BUILD_HASH={:08x}", hash as u32);
}
