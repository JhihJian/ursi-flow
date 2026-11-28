//! 设备名规则。
//!
//! 设备名就是位置契约 `ssh://<设备名>/path` 里的那一节，也是 fs-web 连接表的主键。
//! 按名寻址的路由参数（`/api/devices/{device}/...`）都用 [`is_valid_device`] 校验，
//! 不合法直接 400，不去问 fs-web。

/// 设备名规则：首字符限字母数字，其后允许点、下划线、短横线。
/// 不出现 `user@`、`:port`，那些归连接命令表达。与 `packages/location` 的规则一致。
pub fn is_valid_device(device: &str) -> bool {
    let mut chars = device.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphanumeric() => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_plain_device_names() {
        for name in ["nm105", "NM105", "spike", "a", "host-1", "a_b.c", "10.0.0.5"] {
            assert!(is_valid_device(name), "{name:?} 应合法");
        }
    }

    #[test]
    fn rejects_authority_syntax_and_junk() {
        for name in [
            "", " nm105", "nm105 ", "user@host", "host:22", "-lead", ".lead", "_lead", "a/b",
            "a b", "中文", "a\nb",
        ] {
            assert!(!is_valid_device(name), "{name:?} 应被拒绝");
        }
    }
}
