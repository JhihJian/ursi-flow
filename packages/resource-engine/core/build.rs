use std::fs;
use std::path::Path;

fn fnv1a_update(hash: &mut u64, bytes: &[u8]) {
    for &b in bytes {
        *hash ^= u64::from(b);
        *hash = hash.wrapping_mul(0x100000001b3);
    }
}

fn collect_rs_files(dir: &Path, out: &mut Vec<std::path::PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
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
    files.sort();

    let mut hash: u64 = 0xcbf29ce484222325;
    for path in &files {
        // ssh.rs 仅用于控制端连接远端，不影响 ursi-agent 产物内容。
        if path.file_name().and_then(|n| n.to_str()) == Some("ssh.rs") {
            continue;
        }
        println!("cargo:rerun-if-changed={}", path.display());
        if let Ok(bytes) = fs::read(path) {
            fnv1a_update(&mut hash, path.to_string_lossy().as_bytes());
            fnv1a_update(&mut hash, &bytes);
        }
    }

    println!("cargo:rustc-env=URSI_AGENT_BUILD_HASH={:08x}", hash as u32);
}
