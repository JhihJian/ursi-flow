use anyhow::{bail, Result};

/// Validate device name according to `@ursi/location`: `[A-Za-z0-9][A-Za-z0-9._-]*`.
pub fn is_valid_device(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
}

/// Percent-encode a single path segment following JavaScript's `encodeURIComponent`
/// (unreserved characters: `A-Za-z0-9 - _ . ! ~ * ' ( )`).
fn encode_uri_component(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for byte in segment.as_bytes() {
        let is_unreserved = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if is_unreserved {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

fn decode_uri_component(segment: &str) -> Result<String> {
    let bytes = segment.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                bail!("Invalid percent-encoding in URI segment: {}", segment);
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3])
                .map_err(|_| anyhow::anyhow!("Invalid percent-encoding in URI segment: {}", segment))?;
            let val = u8::from_str_radix(hex, 16)
                .map_err(|_| anyhow::anyhow!("Invalid percent-encoding in URI segment: {}", segment))?;
            out.push(val);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out)
        .map_err(|_| anyhow::anyhow!("Invalid UTF-8 in URI segment: {}", segment))
}

fn normalize_segments<'a>(segments: impl Iterator<Item = &'a str>) -> Vec<&'a str> {
    segments.filter(|s| !s.is_empty()).collect()
}

fn normalize_decoded_segments(segments: Vec<String>) -> String {
    let filtered: Vec<String> = segments.into_iter().filter(|s| !s.is_empty()).collect();
    if filtered.is_empty() {
        "/".to_string()
    } else {
        format!("/{}", filtered.join("/"))
    }
}

fn encode_uri(scheme: &str, device: Option<&str>, normalized_path: &str) -> String {
    let authority = device.unwrap_or("");
    if normalized_path == "/" {
        format!("{scheme}://{authority}/")
    } else {
        let encoded = normalized_path[1..]
            .split('/')
            .map(encode_uri_component)
            .collect::<Vec<_>>()
            .join("/");
        format!("{scheme}://{authority}/{encoded}")
    }
}

/// Parse and normalize an existing URI (`file://...` or `ssh://...`) or bare local path.
pub fn normalize_uri(input: &str, home: Option<&str>) -> Result<String> {
    let raw = input.trim();
    if raw.is_empty() {
        bail!("Project path is empty");
    }

    if let Some(scheme_end) = raw.find("://") {
        let scheme = &raw[..scheme_end];
        let rest = &raw[scheme_end + 3..];
        if scheme != "file" && scheme != "ssh" {
            bail!("Unsupported URI scheme: {}://", scheme);
        }
        let (authority, encoded_path) = match rest.find('/') {
            Some(slash) => (&rest[..slash], &rest[slash..]),
            None => (rest, ""),
        };

        if scheme == "file" {
            if !authority.is_empty() && authority != "localhost" {
                bail!("Invalid file:// URI authority '{}'", authority);
            }
            let mut decoded = Vec::new();
            for seg in encoded_path.split('/').filter(|s| !s.is_empty()) {
                decoded.push(decode_uri_component(seg)?);
            }
            let path = normalize_decoded_segments(decoded);
            return Ok(encode_uri("file", None, &path));
        }

        if authority.is_empty() {
            bail!("Missing device name in ssh:// URI");
        }
        if !is_valid_device(authority) {
            bail!("Invalid device name in ssh:// URI: {}", authority);
        }
        let mut decoded = Vec::new();
        for seg in encoded_path.split('/').filter(|s| !s.is_empty()) {
            decoded.push(decode_uri_component(seg)?);
        }
        let path = normalize_decoded_segments(decoded);
        return Ok(encode_uri("ssh", Some(authority), &path));
    }

    // Bare path
    let target = if raw == "~" || raw.starts_with("~/") {
        let Some(home) = home else {
            bail!("Cannot resolve '~' without HOME directory");
        };
        format!("{}{}", home.trim_end_matches('/'), &raw[1..])
    } else {
        raw.to_string()
    };

    if !target.starts_with('/') {
        bail!("Project path must be an absolute path or URI: {}", raw);
    }

    let segs = normalize_segments(target.split('/'));
    let normalized = if segs.is_empty() {
        "/".to_string()
    } else {
        format!("/{}", segs.join("/"))
    };
    Ok(encode_uri("file", None, &normalized))
}

/// Build the canonical location URI for a `project_path` given an optional remote `device`.
///
/// - If `project_path` is already a URI (`file://` or `ssh://`), it is parsed and normalized.
/// - If `project_path` is a bare path:
///   - With `device = Some(dev)`: builds `ssh://<dev><normalized_path>`.
///   - With `device = None`: builds `file://<normalized_path>`.
pub fn resolve_project_uri(
    project_path: &str,
    device: Option<&str>,
    home: Option<&str>,
) -> Result<String> {
    let raw = project_path.trim();
    if raw.is_empty() {
        bail!("Project path is empty");
    }

    if raw.contains("://") {
        return normalize_uri(raw, home);
    }

    let file_uri = normalize_uri(raw, home)?;
    if let Some(dev) = device {
        if !is_valid_device(dev) {
            bail!("Invalid device name '{}'", dev);
        }
        let encoded_path = file_uri
            .strip_prefix("file://")
            .expect("normalize_uri for bare path always returns file://");
        Ok(format!("ssh://{}{}", dev, encoded_path))
    } else {
        Ok(file_uri)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_and_remote_bare_paths() {
        assert_eq!(
            resolve_project_uri("/data/dev/ursi-flow/", None, None).unwrap(),
            "file:///data/dev/ursi-flow"
        );
        assert_eq!(
            resolve_project_uri("/data//dev///x", None, None).unwrap(),
            "file:///data/dev/x"
        );
        assert_eq!(
            resolve_project_uri("/", None, None).unwrap(),
            "file:///"
        );
        assert_eq!(
            resolve_project_uri("/srv/proj/", Some("nm105"), None).unwrap(),
            "ssh://nm105/srv/proj"
        );
        assert_eq!(
            resolve_project_uri("/srv/proj", Some("NM105"), None).unwrap(),
            "ssh://NM105/srv/proj"
        );
    }

    #[test]
    fn special_characters_percent_encoding() {
        assert_eq!(
            resolve_project_uri("/srv/a b", Some("nm105"), None).unwrap(),
            "ssh://nm105/srv/a%20b"
        );
        assert_eq!(
            resolve_project_uri("/srv/中文", Some("nm105"), None).unwrap(),
            "ssh://nm105/srv/%E4%B8%AD%E6%96%87"
        );
        assert_eq!(
            resolve_project_uri("/srv/a#b/c?d/e%f", Some("nm105"), None).unwrap(),
            "ssh://nm105/srv/a%23b/c%3Fd/e%25f"
        );
        assert_eq!(
            resolve_project_uri("/srv/a'b", Some("nm105"), None).unwrap(),
            "ssh://nm105/srv/a'b"
        );
    }

    #[test]
    fn preserves_already_valid_uris_and_normalizes() {
        assert_eq!(
            resolve_project_uri("ssh://nm105/srv/proj/", Some("other"), None).unwrap(),
            "ssh://nm105/srv/proj"
        );
        assert_eq!(
            resolve_project_uri("file://localhost/data/x/", None, None).unwrap(),
            "file:///data/x"
        );
        assert_eq!(
            resolve_project_uri("~/dev", None, Some("/home/u")).unwrap(),
            "file:///home/u/dev"
        );
    }

    #[test]
    fn rejects_relative_and_invalid_uris() {
        assert!(resolve_project_uri("relative/path", None, None).is_err());
        assert!(resolve_project_uri("smb://nas/share", None, None).is_err());
        assert!(resolve_project_uri("ssh://user@host/srv", None, None).is_err());
        assert!(resolve_project_uri("", None, None).is_err());
    }
}
