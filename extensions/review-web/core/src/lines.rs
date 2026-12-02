//! 会话文件的字节级结构：切行、按前缀分派、取 id 与 parentId。
//!
//! 不设窗口魔数。每行看前缀决定类别，找不到预期的锚点就回退整行解析，不猜。

use memchr::memchr;
use memchr::memmem;

/// 一行在文件里的位置。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Span {
    pub start: u32,
    pub end: u32,
}

/// 行的类别。决定要不要解码、怎么解码。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// `{"type":"session"}`，只有第一行。
    Header,
    /// `message.role === "toolResult"`，占约 79% 字节，永不解码。
    ToolResult,
    Assistant,
    User,
    System,
    /// 带 `systemMessage.sections.skills` 快照。
    Compaction,
    /// `{"type":"label"}`：不进主线，但 id 参与树。
    Label,
    /// 其它条目：只取 id 与 parentId。
    Other,
}

/// 从字节前缀判类别。`line` 是一整行（不含换行）。
pub fn classify(line: &[u8]) -> Kind {
    if line.starts_with(b"{\"type\":\"session\"") {
        return Kind::Header;
    }
    if line.starts_with(b"{\"type\":\"compaction\"") {
        return Kind::Compaction;
    }
    if line.starts_with(b"{\"type\":\"label\"") {
        return Kind::Label;
    }
    if line.starts_with(b"{\"type\":\"message\"") {
        // type、id、parentId、timestamp 加固定标点不到 130 字节，256 内找不到就不是已知形状，交给调用方回退。
        const ANCHOR: usize = 256;
        let head = &line[..line.len().min(ANCHOR)];
        const KEY: &[u8] = b"\"message\":{\"role\":\"";
        if let Some(at) = memmem::find(head, KEY) {
            let rs = at + KEY.len();
            let end = memchr(b'"', &head[rs..]).map(|i| rs + i).unwrap_or(head.len());
            return match &head[rs..end] {
                b"toolResult" => Kind::ToolResult,
                b"assistant" => Kind::Assistant,
                b"user" => Kind::User,
                b"system" => Kind::System,
                _ => Kind::Other,
            };
        }
    }
    Kind::Other
}

/// 按 `\n` 切行，只记偏移，不解码。最后一个换行之后的残片是 pi 正在写的半行，丢弃。
pub fn split_lines(bytes: &[u8]) -> Vec<Span> {
    let mut spans = Vec::with_capacity(1024);
    let mut start = 0usize;
    while let Some(i) = memchr(b'\n', &bytes[start..]) {
        let end = start + i;
        spans.push(Span { start: start as u32, end: end as u32 });
        start = end + 1;
    }
    spans
}

/// 顶级键 `id` 与 `parentId`。
///
/// 这两个键的位置随类型变：message 与 model_change 等在行首；`custom_message` 的 `content`
/// 在前，`compaction` 的 `summary` 可达几十 KB。不能只看行首，也不能取最后一次出现：
/// toolCall 块里恰好有 `"id":"c","name":...`，`,"id":"` 单独一个模式在嵌套里存在。
/// 但 `"id":"…","parentId":` 这个紧邻结构只在顶级出现（toolCall 的 id 后面跟的是 `name`），
/// 所以正向找这个复合模式的第一次出现。
pub fn id_and_parent(line: &[u8]) -> (Option<&[u8]>, Option<Option<&[u8]>>) {
    const ID_KEY: &[u8] = b",\"id\":\"";
    const P_KEY: &[u8] = b",\"parentId\":";
    let mut from = 0usize;
    while let Some(rel) = memmem::find(&line[from..], ID_KEY) {
        let at = from + rel;
        let rs = at + ID_KEY.len();
        let Some(id_len) = memchr(b'"', &line[rs..]) else { return (None, None) };
        let id = &line[rs..rs + id_len];
        let after = &line[rs + id_len + 1..];
        if after.starts_with(P_KEY) {
            let ps = P_KEY.len();
            if after[ps..].starts_with(b"null") {
                return (Some(id), Some(None));
            }
            if after.len() > ps && after[ps] == b'"' {
                let vs = ps + 1;
                if let Some(vlen) = memchr(b'"', &after[vs..]) {
                    return (Some(id), Some(Some(&after[vs..vs + vlen])));
                }
            }
        }
        from = rs + id_len + 1;
    }
    (None, None)
}

/// 一行里 `"timestamp":"..."` 的 ISO 字符串，只认第一次出现。
pub fn entry_timestamp(line: &[u8]) -> Option<&[u8]> {
    const KEY: &[u8] = b"\"timestamp\":\"";
    let at = memmem::find(line, KEY)? + KEY.len();
    let end = memchr(b'"', &line[at..])? + at;
    Some(&line[at..end])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_by_prefix() {
        assert_eq!(classify(br#"{"type":"session","version":3}"#), Kind::Header);
        assert_eq!(classify(br#"{"type":"compaction","id":"k"}"#), Kind::Compaction);
        assert_eq!(classify(br#"{"type":"label","id":"l","targetId":"x"}"#), Kind::Label);
        assert_eq!(classify(br#"{"type":"model_change","id":"m"}"#), Kind::Other);
        assert_eq!(
            classify(br#"{"type":"message","id":"a","parentId":null,"timestamp":"2026-11-20T00:00:00.000Z","message":{"role":"toolResult","toolName":"bash"}}"#),
            Kind::ToolResult
        );
        assert_eq!(
            classify(br#"{"type":"message","id":"a","parentId":"b","timestamp":"2026-11-20T00:00:00.000Z","message":{"role":"assistant","content":[]}}"#),
            Kind::Assistant
        );
    }

    #[test]
    fn role_beyond_anchor_falls_back_to_other() {
        let mut line = String::from(r#"{"type":"message","id":"a","parentId":"b""#);
        line.push_str(&format!(r#","timestamp":"{}","message":{{"role":"user"}}"#, "x".repeat(300)));
        assert_eq!(classify(line.as_bytes()), Kind::Other);
    }

    #[test]
    fn split_drops_trailing_fragment() {
        let spans = split_lines(b"a\nbb\n\nccc");
        assert_eq!(spans.len(), 3);
        assert_eq!((spans[0].start, spans[0].end), (0, 1));
        assert_eq!((spans[1].start, spans[1].end), (2, 4));
        assert_eq!((spans[2].start, spans[2].end), (5, 5));
    }

    #[test]
    fn id_after_long_content() {
        let line = format!(
            r#"{{"type":"custom_message","customType":"x","content":"{}","id":"cm","parentId":"a1","timestamp":"t"}}"#,
            "很长的内容".repeat(50)
        );
        let (id, parent) = id_and_parent(line.as_bytes());
        assert_eq!(id, Some(&b"cm"[..]));
        assert_eq!(parent, Some(Some(&b"a1"[..])));
    }

    #[test]
    fn parent_null() {
        let (id, parent) = id_and_parent(br#"{"type":"model_change","id":"f0","parentId":null,"timestamp":"t"}"#);
        assert_eq!(id, Some(&b"f0"[..]));
        assert_eq!(parent, Some(None));
    }

    #[test]
    fn nested_toolcall_id_is_not_the_row_id() {
        let line = r#"{"type":"message","id":"a1","parentId":"u1","timestamp":"t","message":{"role":"assistant","content":[{"type":"toolCall","id":"c","name":"read","arguments":{"path":"/x"}}]}}"#;
        let (id, parent) = id_and_parent(line.as_bytes());
        assert_eq!(id, Some(&b"a1"[..]));
        assert_eq!(parent, Some(Some(&b"u1"[..])));
    }
}
