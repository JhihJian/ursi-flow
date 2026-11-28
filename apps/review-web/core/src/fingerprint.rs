//! 文件指纹：`(size, mtime_ns, ctime_ns, tail_hash)`。
//!
//! `tail_hash` 是末 4KB 的哈希。它同时解决两件事：末行被 pi 写了一半时哈希不稳定，自然触发
//! 重算；`_rewriteFile` 原地截断重写后 size 与时间戳偶然相同的病态情况。
//! ctime 是 inode 变更时间，`chmod` 会改它，这是一个可接受的假阳性。

use std::path::Path;

/// 指纹。四项全等才视为未变。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
pub struct Fingerprint {
    pub size: u64,
    pub mtime_ns: i64,
    pub ctime_ns: i64,
    /// 末 4KB 的 blake3 哈希，取前 16 字节。
    pub tail_hash: [u8; 16],
}

impl Fingerprint {
    /// 对一个文件算指纹。读末 4KB 是一次微秒级的预读。
    pub fn of(path: &Path) -> std::io::Result<Fingerprint> {
        use std::io::Read;
        let meta = std::fs::metadata(path)?;
        let size = meta.len();
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        #[cfg(unix)]
        let (mtime_ns, ctime_ns) = (meta.mtime_nsec(), meta.ctime_nsec());
        #[cfg(not(unix))]
        let (mtime_ns, ctime_ns) = (
            meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_nanos() as i64).unwrap_or(0),
            meta.created().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_nanos() as i64).unwrap_or(0),
        );
        let mut file = std::fs::File::open(path)?;
        let tail_len = size.min(4 * 1024) as usize;
        let mut tail = vec![0u8; tail_len];
        if tail_len > 0 {
            use std::io::Seek;
            file.seek(std::io::SeekFrom::Start(size - tail_len as u64))?;
            file.read_exact(&mut tail)?;
        }
        let mut hasher = blake3::Hasher::new();
        hasher.update(&tail);
        let digest = *hasher.finalize().as_bytes();
        let mut tail_hash = [0u8; 16];
        tail_hash.copy_from_slice(&digest[..16]);
        Ok(Fingerprint { size, mtime_ns, ctime_ns, tail_hash })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn changes_on_append_and_on_same_size_rewrite() {
        let dir = std::env::temp_dir().join(format!("review-fp-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.jsonl");
        std::fs::write(&path, b"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa").unwrap();
        let a = Fingerprint::of(&path).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        f.write_all(b"bbbb").unwrap();
        drop(f);
        let b = Fingerprint::of(&path).unwrap();
        assert_ne!(a, b);
        assert_ne!(a.size, b.size);
        // 同 size 不同内容：mtime 与 ctime 可能相同（极快重写），tail_hash 必须不同
        std::fs::write(&path, b"cccccccccccccccccccccccccccccccc").unwrap();
        let c = Fingerprint::of(&path).unwrap();
        assert_eq!(a.size, c.size);
        assert_ne!(a.tail_hash, c.tail_hash);
        assert_ne!(a, c);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
