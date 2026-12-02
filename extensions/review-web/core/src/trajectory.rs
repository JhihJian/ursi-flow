//! 轨迹索引：扫一遍文件，产出「哪些行在当前分支上、每个 turn 在哪」。
//!
//! 只产索引不产行。行字节由 Node 原样 pipe，浏览器增量解析，不在这里建任何对象树。
//! 设计与实测见 docs/design/review-web/TRAJECTORY-STREAM.md。
//!
//! turn 的边界与 viewer 的 `buildRows` 一致：`message.role === "user"` 开新 turn。
//! 其它行挂在当前 turn 上；第一个 user 行之前的行归 turn 0（没有 user 行的会话只有一个 turn 0）。

use std::collections::HashSet;

use crate::branch::{mainline, Node};
use crate::lines::{classify, entry_timestamp, id_and_parent, split_lines, Kind};

/// 一行的索引。偏移是文件内的绝对字节，长度不含行尾 `\n`。u32 上限 4GB，pi-web 的轨迹上限是 64MB。
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineIndex {
    /// 文件内第几行，从 0 起。
    pub line: u32,
    pub start: u32,
    pub end: u32,
    pub kind: LineKind,
    /// 是否在当前分支上。不在的行前端不 parse。
    pub on_branch: bool,
    /// 属于第几个 turn。
    pub turn: u32,
    /// 时间戳毫秒。没有或解析不了为 None。
    pub at: Option<i64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LineKind {
    Header,
    User,
    Assistant,
    ToolResult,
    System,
    Compaction,
    Other,
}

/// 一个 turn 的索引。
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnIndex {
    pub turn: u32,
    /// 这个 turn 的第一行（user 行）与最后一行。
    pub first_line: u32,
    pub last_line: u32,
    /// turn 的字节范围 `[start, end)`，含行间的 `\n`。
    pub start: u32,
    pub end: u32,
    /// user 行的 id，也是 viewer 里 turn 的锚点。
    pub id: Option<String>,
    pub at: Option<i64>,
}

/// 整个文件的索引。
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrajectoryIndex {
    /// 扫描时的文件长度。流式传输按这个长度截断，文件被追加也不影响本次。
    pub len: u64,
    pub lines: Vec<LineIndex>,
    pub turns: Vec<TurnIndex>,
}

/// 给 mmap 的字节建索引。文件必须是 pi 格式（首行 `{"type":"session"`），否则返回 None。
pub fn index(bytes: &[u8]) -> Option<TrajectoryIndex> {
    if !bytes.starts_with(b"{\"type\":\"session\"") {
        return None;
    }
    let spans = split_lines(bytes);
    let nodes: Vec<Node<'_>> = spans
        .iter()
        .enumerate()
        .map(|(i, s)| {
            let line = &bytes[s.start as usize..s.end as usize];
            let (id, parent_id) = id_and_parent(line);
            Node { index: i, id, parent_id, kind: classify(line) }
        })
        .collect();
    let branch = mainline(&nodes);
    let on_branch: HashSet<usize> = branch.iter().copied().collect();

    let mut lines = Vec::with_capacity(spans.len());
    let mut turns: Vec<TurnIndex> = Vec::new();
    let mut current_turn: u32 = 0;
    for (i, s) in spans.iter().enumerate() {
        let line = &bytes[s.start as usize..s.end as usize];
        let kind = line_kind(nodes[i].kind);
        let on = on_branch.contains(&i);
        if on && kind == LineKind::User {
            current_turn = turns.len() as u32 + 1;
        }
        let at = entry_timestamp(line).and_then(|ts| std::str::from_utf8(ts).ok()).and_then(parse_iso_ms);
        let line_no = i as u32;
        lines.push(LineIndex { line: line_no, start: s.start, end: s.end, kind, on_branch: on, turn: current_turn, at });

        if !on {
            continue;
        }
        if kind == LineKind::User {
            turns.push(TurnIndex {
                turn: current_turn,
                first_line: line_no,
                last_line: line_no,
                start: s.start,
                end: line_end(bytes, s.end),
                id: nodes[i].id.map(|b| String::from_utf8_lossy(b).into_owned()),
                at,
            });
        } else if let Some(t) = turns.last_mut() {
            t.last_line = line_no;
            t.end = line_end(bytes, s.end);
        }
        // turn 0（第一个 user 行之前的行）不建 TurnIndex：viewer 的 buildRows 会用
        // ensureTurn 兜底把它们挂到一个无名 turn。前端按 lines 自己处理。
    }
    Some(TrajectoryIndex { len: bytes.len() as u64, lines, turns })
}

/// 行的下一个 `\n` 之后，或者文件末尾。切片要含行尾，不然拼回去少换行。
fn line_end(bytes: &[u8], end: u32) -> u32 {
    let e = end as usize;
    if e < bytes.len() && bytes[e] == b'\n' { (e + 1) as u32 } else { end }
}

fn line_kind(k: Kind) -> LineKind {
    match k {
        Kind::Header => LineKind::Header,
        Kind::User => LineKind::User,
        Kind::Assistant => LineKind::Assistant,
        Kind::ToolResult => LineKind::ToolResult,
        Kind::System => LineKind::System,
        Kind::Compaction => LineKind::Compaction,
        Kind::Label | Kind::Other => LineKind::Other,
    }
}

fn parse_iso_ms(s: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(s).ok().map(|t| t.timestamp_millis())
}

/// 一个切片：`[start, end)` 字节，以及它覆盖的范围。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Slice {
    pub start: u64,
    pub end: u64,
    /// 第一个 turn 的编号（片内第一个 user 行开的 turn；片从 turn 中间开始时是那个 turn）。
    pub first_turn: u32,
    pub last_turn: u32,
    /// 片内第一行是它所属 turn 的第几行（0 起）。大于 0 说明这个 turn 被切开了，前面的行在上一片。
    pub offset_in_turn: u32,
    /// 是否已到文件头。到头后再翻返回 None。
    pub at_start: bool,
}

/// 从尾端取一个切片：预算 `budget` 字节，优先在 turn 边界停。
///
/// 单个 turn 比预算大时在 turn 内按行切：最后一个 turn 15MB 不能让首屏等 15MB。
/// `before` 是上一次切片的起始字节，第一次传文件长度。
pub fn tail_slice(index: &TrajectoryIndex, before: u64, budget: u64) -> Option<Slice> {
    let turns = &index.turns;
    // 找到起点在 before 之前的最后一个 turn。
    let last_turn = turns.iter().rposition(|t| (t.start as u64) < before)?;
    // 片的右端是上一次切到的位置，第一次是文件末尾。
    let end = before;
    let turn = &turns[last_turn];
    let turn_bytes = end - turn.start as u64;

    if turn_bytes <= budget {
        // 从这个 turn 往前收，收满预算或到头为止。
        let mut first_turn = last_turn;
        let mut bytes = turn_bytes;
        while first_turn > 0 {
            let prev = &turns[first_turn - 1];
            let prev_bytes = (prev.end - prev.start) as u64;
            if bytes + prev_bytes > budget {
                break;
            }
            bytes += prev_bytes;
            first_turn -= 1;
        }
        let at_start = first_turn == 0;
        let start = if at_start { 0 } else { turns[first_turn].start as u64 };
        return Some(Slice { start, end, first_turn: turns[first_turn].turn, last_turn: turns[last_turn].turn, offset_in_turn: 0, at_start });
    }

    // 这个 turn 自己就超预算：在 turn 内按行向前收，从 turn 的最后一行开始。
    // 只收分支上的行；分支外的行跳过（前端不 parse 它们，也不该传）。
    let first_line = turn.first_line as usize;
    // 从 before 之前的最后一行开始收：上一片切在 turn 中间时，turn 的 last_line 已经传过了。
    let last_line = index.lines[..=turn.last_line as usize].iter().rposition(|l| (l.start as u64) < before)?;
    let mut cursor = last_line + 1; // 半开：[cursor, last_line] 是已收的
    let mut bytes = 0u64;
    while cursor > first_line {
        let l = &index.lines[cursor - 1];
        if !l.on_branch {
            cursor -= 1;
            continue;
        }
        let lbytes = (index.line_end(cursor - 1) - l.start) as u64;
        if bytes > 0 && bytes + lbytes > budget {
            break;
        }
        bytes += lbytes;
        cursor -= 1;
        if bytes >= budget {
            break;
        }
    }
    // cursor 可能停在分支外的行上，往前找第一个分支上的行作为片的第一行。
    while cursor > first_line && !index.lines[cursor].on_branch {
        cursor += 1;
    }
    let start = index.lines[cursor].start as u64;
    Some(Slice {
        start,
        end,
        first_turn: turn.turn,
        last_turn: turn.turn,
        offset_in_turn: u32::try_from(cursor - first_line).unwrap(),
        at_start: cursor == first_line && turn.first_line == 0,
    })
}

impl TrajectoryIndex {
    /// 第 `line` 行的结束字节，含行尾 `\n`。
    pub fn line_end(&self, line: usize) -> u32 {
        match self.lines.get(line + 1) {
            Some(next) => next.start,
            None => self.len as u32,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn user(id: &str, parent: &str, at: &str) -> String {
        let parent = if parent == "null" { "null".to_string() } else { format!("\"{parent}\"") };
        format!(r#"{{"type":"message","id":"{id}","parentId":{parent},"timestamp":"{at}","message":{{"role":"user","content":[{{"type":"text","text":"q"}}]}}}}"#)
    }
    fn assistant(id: &str, parent: &str, at: &str) -> String {
        format!(r#"{{"type":"message","id":"{id}","parentId":"{parent}","timestamp":"{at}","message":{{"role":"assistant","content":[{{"type":"text","text":"a"}}]}}}}"#)
    }
    fn header(id: &str) -> String {
        format!(r#"{{"type":"session","version":3,"id":"{id}","timestamp":"2026-11-20T00:00:00.000Z","cwd":"/p"}}"#)
    }

    #[test]
    fn turns_open_on_user_and_span_to_next_user() {
        let mut f = header("s");
        f.push('\n');
        f.push_str(&user("u1", "null", "2026-11-20T00:00:01.000Z"));
        f.push('\n');
        f.push_str(&assistant("a1", "u1", "2026-11-20T00:00:02.000Z"));
        f.push('\n');
        f.push_str(&user("u2", "a1", "2026-11-20T00:00:03.000Z"));
        f.push('\n');
        let idx = index(f.as_bytes()).unwrap();
        assert_eq!(idx.len, f.len() as u64);
        assert_eq!(idx.turns.len(), 2);
        assert_eq!(idx.turns[0].first_line, 1);
        assert_eq!(idx.turns[0].last_line, 2);
        assert_eq!(idx.turns[0].id.as_deref(), Some("u1"));
        assert_eq!(idx.turns[1].first_line, 3);
        assert_eq!(idx.lines[0].kind, LineKind::Header);
        assert_eq!(idx.lines[0].turn, 0);
        assert_eq!(idx.lines[1].turn, 1);
        assert_eq!(idx.lines[2].turn, 1);
        assert_eq!(idx.lines[3].turn, 2);
        // end 含行尾
        assert_eq!(idx.turns[0].end, idx.turns[1].start);
        assert_eq!(idx.turns[1].end, f.len() as u32);
        assert!(idx.lines.iter().all(|l| l.on_branch));
    }

    #[test]
    fn forked_rows_are_off_branch() {
        let mut f = header("s");
        f.push('\n');
        f.push_str(&user("u1", "null", "2026-11-20T00:00:01.000Z"));
        f.push('\n');
        f.push_str(&assistant("a1", "u1", "2026-11-20T00:00:02.000Z"));
        f.push('\n');
        f.push_str(user("fork", "a1", "2026-11-20T00:00:02.500Z").as_str());
        f.push('\n');
        f.push_str(&user("u2", "a1", "2026-11-20T00:00:03.000Z"));
        f.push('\n');
        let idx = index(f.as_bytes()).unwrap();
        let off: Vec<u32> = idx.lines.iter().filter(|l| !l.on_branch).map(|l| l.line).collect();
        assert_eq!(off, vec![3], "fork 行不在分支上");
        assert_eq!(idx.turns.len(), 2, "fork 行不开 turn");
        assert_eq!(idx.turns[1].id.as_deref(), Some("u2"));
    }

    #[test]
    fn tail_slice_aligns_to_turn_and_respects_budget() {
        let mut f = header("s");
        f.push('\n');
        for i in 0..5u32 {
            let parent = if i == 0 { "null".to_string() } else { format!("a{}", i - 1) };
            f.push_str(&user(&format!("u{i}"), &parent, "2026-11-20T00:00:01.000Z"));
            f.push('\n');
            f.push_str(&assistant(&format!("a{i}"), &format!("u{i}"), "2026-11-20T00:00:02.000Z"));
            f.push('\n');
        }
        let idx = index(f.as_bytes()).unwrap();
        let one_turn = (idx.turns[1].end - idx.turns[1].start) as u64;
        // 预算刚好一个 turn：只取最后一个
        let s1 = tail_slice(&idx, idx.len, one_turn).unwrap();
        assert_eq!((idx.turns[4].end, idx.turns[1].end - idx.turns[1].start, idx.turns[4].end - idx.turns[4].start), (idx.len as u32, one_turn as u32, one_turn as u32), "最后一个 turn 的 end 要等于 len");
        assert_eq!((s1.first_turn, s1.last_turn, s1.at_start), (5, 5, false));
        assert_eq!(s1.start, idx.turns[4].start as u64);
        assert_eq!(s1.end, idx.len);
        // 预算三个 turn
        let s2 = tail_slice(&idx, idx.len, one_turn * 3).unwrap();
        assert_eq!((s2.first_turn, s2.last_turn), (3, 5));
        assert_eq!(s2.start, idx.turns[2].start as u64);
        // 再往前翻：从上次的 start 继续，剩 2 个一起带上，到头
        let s3 = tail_slice(&idx, s2.start, one_turn * 3).unwrap();
        assert_eq!((s3.first_turn, s3.last_turn, s3.at_start), (1, 2, true));
        assert_eq!(s3.start, 0, "翻到头时把 session 头带上");
        assert!(tail_slice(&idx, s3.start, one_turn * 3).is_none());
        // 预算刚好两个 turn：不偷第 3 个
        let s4 = tail_slice(&idx, idx.len, one_turn * 2).unwrap();
        assert_eq!((s4.first_turn, s4.start), (4, idx.turns[3].start as u64));
    }

    #[test]
    fn tail_slice_splits_inside_huge_turn() {
        // 3 个 turn，最后一个 turn 有一行 1MB 的 toolResult，预算 256KB：片要在 turn 内按行切。
        let big = "x".repeat(1024 * 1024);
        let mut f = header("s");
        f.push('\n');
        f.push_str(&user("u1", "null", "2026-11-20T00:00:01.000Z"));
        f.push('\n');
        f.push_str(&assistant("a1", "u1", "2026-11-20T00:00:02.000Z"));
        f.push('\n');
        f.push_str(&user("u2", "a1", "2026-11-20T00:00:03.000Z"));
        f.push('\n');
        f.push_str(r#"{"type":"message","id":"a2","parentId":"u2","timestamp":"2026-11-20T00:00:04.000Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"read"}]}}"#);
        f.push('\n');
        f.push_str(&format!(r#"{{"type":"message","id":"r1","parentId":"a2","timestamp":"2026-11-20T00:00:05.000Z","message":{{"role":"toolResult","toolCallId":"c1","content":[{{"type":"text","text":"{big}"}}]}}}}"#));
        f.push('\n');
        f.push_str(&assistant("a3", "r1", "2026-11-20T00:00:06.000Z"));
        f.push('\n');
        let idx = index(f.as_bytes()).unwrap();
        assert_eq!(idx.turns.len(), 2);
        // 行号：0 头 1 u1 2 a1 3 u2 4 a2(toolCall) 5 r1(1MB) 6 a3
        // 第一片：只有 a3（小行），不把前面 1MB 的 r1 拖进来
        let s1 = tail_slice(&idx, idx.len, 256 * 1024).unwrap();
        assert_eq!((s1.first_turn, s1.offset_in_turn), (2, 3), "turn 2 的第 3 行（a3）：turn 内行号从 0 起，u2=0 a2=1 r1=2 a3=3");
        assert_eq!(s1.start, idx.lines[6].start as u64);
        assert_eq!(s1.end, idx.len);
        assert!(!s1.at_start);
        // 第二片：r1 自己一片。单行超预算也整行带上，不劈行
        let s2 = tail_slice(&idx, s1.start, 256 * 1024).unwrap();
        assert_eq!((s2.first_turn, s2.offset_in_turn), (2, 2));
        assert_eq!(s2.start, idx.lines[5].start as u64);
        assert_eq!(s2.end, s1.start);
        assert!(s2.end - s2.start > 1024 * 1024);
        // 第三片：剩下的头 + u1 + a1 + u2 + a2 都在预算内，一次收完到头
        let s3 = tail_slice(&idx, s2.start, 256 * 1024).unwrap();
        assert_eq!((s3.first_turn, s3.last_turn, s3.at_start, s3.start, s3.end), (1, 2, true, 0, s2.start));
        assert!(tail_slice(&idx, s3.start, 256 * 1024).is_none());
        // 片拼起来 = 整个文件
        assert_eq!(s1.end, idx.len);
        assert_eq!(s1.start, s2.end);
        assert_eq!(s2.start, s3.end);
    }

    #[test]
    fn tail_slice_whole_file_within_budget_starts_at_zero() {
        let f = format!("{}\n{}\n", header("s"), user("u1", "null", "2026-11-20T00:00:01.000Z"));
        let idx = index(f.as_bytes()).unwrap();
        let s = tail_slice(&idx, idx.len, 1 << 20).unwrap();
        assert_eq!((s.start, s.at_start, s.first_turn, s.last_turn), (0, true, 1, 1));
    }

    #[test]
    fn non_pi_file_returns_none() {
        assert!(index(b"{\"type\":\"queue-operation\"}\n").is_none());
    }

    #[test]
    fn timestamp_is_parsed() {
        let f = format!("{}\n{}\n", header("s"), user("u1", "null", "2026-11-20T00:00:01.000Z"));
        let idx = index(f.as_bytes()).unwrap();
        assert_eq!(idx.lines[1].at, Some(1_795_132_801_000));
        assert_eq!(idx.turns[0].at, Some(1_795_132_801_000));
    }
}
