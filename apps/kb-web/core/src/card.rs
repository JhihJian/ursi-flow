use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use unicode_normalization::UnicodeNormalization;

use crate::{parse_id, CoreError};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Card {
    pub id: String,
    pub title: String,
    pub body: String,
    #[serde(default)]
    pub cues: Vec<String>,
    #[serde(default)]
    pub refs: Vec<String>,
    pub created: String,
    #[serde(default)]
    pub superseded_by: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub aliases: Vec<String>,
}

/// Derives the Unicode NFC normalized filename `{id}-{title}.md`.
pub fn card_file_name(id: &str, title: &str) -> String {
    format!("{id}-{title}.md").nfc().collect()
}

/// Validates that a single file name (not a path) is safe and NFC-normalized.
pub fn validate_file_name(name: &str) -> Result<(), CoreError> {
    if name.is_empty() {
        return Err(CoreError::new("E_INVALID_FILENAME", "文件名不能为空"));
    }
    if name.contains('/') || name.contains('\\') || name.contains('\0') {
        return Err(CoreError::new(
            "E_INVALID_FILENAME",
            format!("文件名包含非法路径分隔符或空字节: {name:?}"),
        ));
    }
    if name == "." || name == ".." || name.contains("..") {
        return Err(CoreError::new(
            "E_INVALID_FILENAME",
            format!("文件名包含非法路径回溯片段: {name:?}"),
        ));
    }
    if name.chars().any(|c| c.is_control()) {
        return Err(CoreError::new(
            "E_INVALID_FILENAME",
            format!("文件名包含控制字符: {name:?}"),
        ));
    }
    Ok(())
}

/// Extracts unique `[[target]]` mentions from Markdown body while ignoring fenced and inline code.
pub fn extract_mentions(body: &str) -> Vec<String> {
    let mut mentions = Vec::new();
    let mut seen = HashSet::new();
    let bytes = body.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    let mut at_line_start = true;
    let mut fence: Option<(u8, usize)> = None;

    while i < len {
        if at_line_start {
            // Count up to 3 leading spaces for CommonMark fence detection.
            let mut j = i;
            let mut spaces = 0;
            while j < len && bytes[j] == b' ' && spaces < 3 {
                j += 1;
                spaces += 1;
            }
            if j < len && (bytes[j] == b'`' || bytes[j] == b'~') {
                let marker = bytes[j];
                let mut count = 0;
                let mut k = j;
                while k < len && bytes[k] == marker {
                    k += 1;
                    count += 1;
                }
                if count >= 3 {
                    if let Some((f_char, f_len)) = fence {
                        if f_char == marker && count >= f_len {
                            let rest_is_ws = bytes[k..]
                                .iter()
                                .take_while(|&&b| b != b'\n')
                                .all(|&b| b == b' ' || b == b'\t' || b == b'\r');
                            if rest_is_ws {
                                fence = None;
                            }
                        }
                    } else if !(marker == b'`'
                        && bytes[k..]
                            .iter()
                            .take_while(|&&b| b != b'\n')
                            .any(|&b| b == b'`'))
                    {
                        fence = Some((marker, count));
                    }
                    // Advance to end of fence line.
                    while i < len && bytes[i] != b'\n' {
                        i += 1;
                    }
                    if i < len && bytes[i] == b'\n' {
                        i += 1;
                    }
                    at_line_start = true;
                    continue;
                }
            }
        }

        if fence.is_some() {
            if bytes[i] == b'\n' {
                at_line_start = true;
            } else {
                at_line_start = false;
            }
            i += 1;
            continue;
        }

        // Inline code span: match exact backtick run.
        if bytes[i] == b'`' {
            let mut ticks = 0;
            let start = i;
            while i < len && bytes[i] == b'`' {
                ticks += 1;
                i += 1;
            }
            if let Some(close_pos) = find_closing_backticks(bytes, i, ticks) {
                i = close_pos + ticks;
                at_line_start = false;
                continue;
            } else {
                // Unmatched backticks: treat as literal text after the run.
                let _ = start;
                at_line_start = false;
                continue;
            }
        }

        // Check `[[...]]`
        if bytes[i] == b'[' && i + 1 < len && bytes[i + 1] == b'[' {
            let content_start = i + 2;
            let mut k = content_start;
            let mut valid = true;
            while k + 1 < len {
                if bytes[k] == b'\n' || bytes[k] == b'[' {
                    valid = false;
                    break;
                }
                if bytes[k] == b']' && bytes[k + 1] == b']' {
                    break;
                }
                k += 1;
            }
            if valid && k + 1 < len && bytes[k] == b']' && bytes[k + 1] == b']' {
                let target = body[content_start..k].trim();
                if !target.is_empty() && seen.insert(target.to_string()) {
                    mentions.push(target.to_string());
                }
                i = k + 2;
                at_line_start = false;
                continue;
            }
        }

        at_line_start = bytes[i] == b'\n';
        i += 1;
    }

    mentions
}

fn find_closing_backticks(bytes: &[u8], mut pos: usize, target_len: usize) -> Option<usize> {
    let len = bytes.len();
    while pos < len {
        if bytes[pos] == b'`' {
            let start = pos;
            let mut count = 0;
            while pos < len && bytes[pos] == b'`' {
                count += 1;
                pos += 1;
            }
            if count == target_len {
                return Some(start);
            }
        } else {
            pos += 1;
        }
    }
    None
}

/// Losslessly formats a `Card` into YAML frontmatter + Markdown body.
pub fn format_card(card: &Card) -> String {
    let mut out = String::with_capacity(256 + card.body.len());
    out.push_str("---\n");
    out.push_str("id: ");
    push_id_or_quoted(&mut out, &card.id);
    out.push('\n');

    out.push_str("title: ");
    push_yaml_quoted(&mut out, &card.title);
    out.push('\n');

    out.push_str("cues: ");
    push_yaml_list(&mut out, &card.cues, true);
    out.push('\n');

    out.push_str("refs: ");
    push_yaml_list(&mut out, &card.refs, true);
    out.push('\n');

    out.push_str("created: ");
    push_yaml_quoted(&mut out, &card.created);
    out.push('\n');

    if let Some(sup) = &card.superseded_by {
        out.push_str("supersededBy: ");
        push_id_or_quoted(&mut out, sup);
        out.push('\n');
    }

    if !card.aliases.is_empty() {
        out.push_str("aliases: ");
        push_yaml_list(&mut out, &card.aliases, true);
        out.push('\n');
    }

    out.push_str("---\n");
    if !card.body.is_empty() {
        out.push('\n');
        out.push_str(&card.body);
    }
    out
}

fn push_id_or_quoted(out: &mut String, s: &str) {
    if parse_id(s).is_some() {
        out.push_str(s);
    } else {
        push_yaml_quoted(out, s);
    }
}

fn push_yaml_list(out: &mut String, items: &[String], always_quote: bool) {
    out.push('[');
    for (idx, item) in items.iter().enumerate() {
        if idx > 0 {
            out.push_str(", ");
        }
        if always_quote {
            push_yaml_quoted(out, item);
        } else {
            push_id_or_quoted(out, item);
        }
    }
    out.push(']');
}

fn push_yaml_quoted(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write;
                let _ = write!(out, "\\u{:04X}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// Parses a Markdown card with YAML frontmatter into a `Card`.
pub fn parse_card(markdown: &str) -> Result<Card, CoreError> {
    let (fm_text, body) = split_frontmatter(markdown)?;

    let mut id: Option<String> = None;
    let mut title: Option<String> = None;
    let mut cues: Vec<String> = Vec::new();
    let mut refs: Vec<String> = Vec::new();
    let mut created: Option<String> = None;
    let mut superseded_by: Option<String> = None;
    let mut aliases: Vec<String> = Vec::new();

    let lines: Vec<&str> = fm_text.lines().collect();
    let mut idx = 0;

    while idx < lines.len() {
        let raw_line = lines[idx].trim_end_matches('\r');
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            idx += 1;
            continue;
        }

        let Some(colon_pos) = raw_line.find(':') else {
            return Err(CoreError::new(
                "E_PARSE_CARD",
                format!("Frontmatter 行缺少冒号分隔符: {raw_line}"),
            ));
        };
        let key = raw_line[..colon_pos].trim();
        let val_part = raw_line[colon_pos + 1..].trim();

        match key {
            "id" => {
                let parsed = parse_scalar(val_part)?;
                if parsed.is_empty() {
                    return Err(CoreError::new("E_PARSE_CARD", "卡片 id 不能为空"));
                }
                id = Some(parsed);
                idx += 1;
            }
            "title" => {
                let parsed = parse_scalar(val_part)?;
                title = Some(parsed);
                idx += 1;
            }
            "created" => {
                let parsed = parse_scalar(val_part)?;
                created = Some(parsed);
                idx += 1;
            }
            "supersededBy" | "superseded_by" => {
                if val_part.is_empty() || val_part == "null" || val_part == "~" {
                    superseded_by = None;
                } else {
                    let parsed = parse_scalar(val_part)?;
                    if parsed.is_empty() {
                        superseded_by = None;
                    } else {
                        superseded_by = Some(parsed);
                    }
                }
                idx += 1;
            }
            "cues" => {
                let (items, next_idx) = parse_list_field(val_part, &lines, idx + 1)?;
                cues = items;
                idx = next_idx;
            }
            "refs" => {
                let (items, next_idx) = parse_list_field(val_part, &lines, idx + 1)?;
                refs = items;
                idx = next_idx;
            }
            "aliases" => {
                let (items, next_idx) = parse_list_field(val_part, &lines, idx + 1)?;
                aliases = items;
                idx = next_idx;
            }
            other => {
                return Err(CoreError::new(
                    "E_PARSE_CARD",
                    format!("未知的 Frontmatter 字段: {other}"),
                ));
            }
        }
    }

    let id = id.ok_or_else(|| CoreError::new("E_PARSE_CARD", "缺少必填字段 id"))?;
    if parse_id(&id).is_none() {
        return Err(CoreError::new(
            "E_INVALID_ID",
            format!("非法知识卡编号: {id}"),
        ));
    }

    let title = title.ok_or_else(|| CoreError::new("E_PARSE_CARD", "缺少必填字段 title"))?;
    if title.trim().is_empty() {
        return Err(CoreError::new("E_PARSE_CARD", "卡片 title 不能为空"));
    }

    let created = created.ok_or_else(|| CoreError::new("E_PARSE_CARD", "缺少必填字段 created"))?;
    if created.trim().is_empty() {
        return Err(CoreError::new("E_PARSE_CARD", "卡片 created 不能为空"));
    }

    if let Some(sup) = &superseded_by {
        if parse_id(sup).is_none() {
            return Err(CoreError::new(
                "E_INVALID_ID",
                format!("supersededBy 包含非法知识卡编号: {sup}"),
            ));
        }
    }

    Ok(Card {
        id,
        title,
        body,
        cues,
        refs,
        created,
        superseded_by,
        aliases,
    })
}

fn split_frontmatter(markdown: &str) -> Result<(&str, String), CoreError> {
    let after_open = if let Some(rest) = markdown.strip_prefix("---\n") {
        rest
    } else if let Some(rest) = markdown.strip_prefix("---\r\n") {
        rest
    } else {
        return Err(CoreError::new(
            "E_PARSE_CARD",
            "卡片必须以 `---` Frontmatter 头开始",
        ));
    };

    // Scan lines to find closing `---`.
    let mut offset = 0;
    for line in after_open.split_inclusive('\n') {
        let stripped = line.trim_end_matches(&['\r', '\n'][..]);
        if stripped == "---" {
            let fm = &after_open[..offset];
            let mut body_slice = &after_open[offset + line.len()..];
            if let Some(rest) = body_slice.strip_prefix("\r\n") {
                body_slice = rest;
            } else if let Some(rest) = body_slice.strip_prefix('\n') {
                body_slice = rest;
            }
            return Ok((fm, body_slice.to_string()));
        }
        offset += line.len();
    }

    // Also allow closing `---` at EOF without trailing newline.
    if after_open[offset..].trim_end_matches('\r') == "---" {
        return Ok((&after_open[..offset], String::new()));
    }

    Err(CoreError::new(
        "E_PARSE_CARD",
        "Frontmatter 缺少闭合的 `---` 分隔行",
    ))
}

fn parse_list_field(
    val_part: &str,
    lines: &[&str],
    mut idx: usize,
) -> Result<(Vec<String>, usize), CoreError> {
    if !val_part.is_empty() {
        if val_part == "null" || val_part == "~" {
            return Ok((Vec::new(), idx));
        }
        let items = parse_flow_list(val_part)?;
        return Ok((items, idx));
    }

    let mut items = Vec::new();
    while idx < lines.len() {
        let raw = lines[idx].trim_end_matches('\r');
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            idx += 1;
            continue;
        }
        if let Some(after_dash) = trimmed.strip_prefix('-') {
            if after_dash.is_empty() || after_dash.starts_with(' ') || after_dash.starts_with('\t')
            {
                let item_raw = after_dash.trim();
                items.push(parse_scalar(item_raw)?);
                idx += 1;
                continue;
            }
        }
        break;
    }
    Ok((items, idx))
}

fn parse_flow_list(input: &str) -> Result<Vec<String>, CoreError> {
    let trimmed = strip_inline_comment(input).trim();
    if !trimmed.starts_with('[') || !trimmed.ends_with(']') {
        return Err(CoreError::new(
            "E_PARSE_CARD",
            format!("列表字段格式非法: {input}"),
        ));
    }
    let inner = trimmed[1..trimmed.len() - 1].trim();
    if inner.is_empty() {
        return Ok(Vec::new());
    }

    let mut items = Vec::new();
    let bytes = inner.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        if bytes[i] == b'"' {
            let (s, next) = parse_double_quoted(&inner[i..])?;
            items.push(s);
            i += next;
        } else if bytes[i] == b'\'' {
            let (s, next) = parse_single_quoted(&inner[i..])?;
            items.push(s);
            i += next;
        } else {
            let start = i;
            while i < bytes.len() && bytes[i] != b',' {
                i += 1;
            }
            let raw = inner[start..i].trim();
            if raw.is_empty() {
                return Err(CoreError::new(
                    "E_PARSE_CARD",
                    format!("列表包含空项: {input}"),
                ));
            }
            items.push(raw.to_string());
        }
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i < bytes.len() {
            if bytes[i] == b',' {
                i += 1;
            } else {
                return Err(CoreError::new(
                    "E_PARSE_CARD",
                    format!("列表分隔符错误: {input}"),
                ));
            }
        }
    }
    Ok(items)
}

fn parse_scalar(input: &str) -> Result<String, CoreError> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.starts_with('"') {
        let (s, consumed) = parse_double_quoted(trimmed)?;
        let rest = strip_inline_comment(&trimmed[consumed..]).trim();
        if !rest.is_empty() {
            return Err(CoreError::new(
                "E_PARSE_CARD",
                format!("引号标量后存在多余内容: {input}"),
            ));
        }
        Ok(s)
    } else if trimmed.starts_with('\'') {
        let (s, consumed) = parse_single_quoted(trimmed)?;
        let rest = strip_inline_comment(&trimmed[consumed..]).trim();
        if !rest.is_empty() {
            return Err(CoreError::new(
                "E_PARSE_CARD",
                format!("引号标量后存在多余内容: {input}"),
            ));
        }
        Ok(s)
    } else {
        Ok(strip_inline_comment(trimmed).trim().to_string())
    }
}

fn strip_inline_comment(s: &str) -> &str {
    let bytes = s.as_bytes();
    let mut in_dq = false;
    let mut in_sq = false;
    let mut i = 0;
    while i < bytes.len() {
        if in_dq {
            if bytes[i] == b'\\' {
                i += 2;
                continue;
            }
            if bytes[i] == b'"' {
                in_dq = false;
            }
        } else if in_sq {
            if bytes[i] == b'\'' {
                if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                    i += 2;
                    continue;
                }
                in_sq = false;
            }
        } else {
            if bytes[i] == b'"' && i == 0 {
                in_dq = true;
            } else if bytes[i] == b'\'' && i == 0 {
                in_sq = true;
            } else if bytes[i] == b'#' && (i == 0 || bytes[i - 1].is_ascii_whitespace()) {
                return &s[..i];
            }
        }
        i += 1;
    }
    s
}

fn parse_double_quoted(input: &str) -> Result<(String, usize), CoreError> {
    let mut chars = input.char_indices();
    match chars.next() {
        Some((0, '"')) => {}
        _ => {
            return Err(CoreError::new("E_PARSE_CARD", "双引号字符串格式非法"));
        }
    }
    let mut out = String::new();
    while let Some((idx, ch)) = chars.next() {
        if ch == '"' {
            return Ok((out, idx + 1));
        }
        if ch == '\\' {
            let Some((_, esc)) = chars.next() else {
                return Err(CoreError::new("E_PARSE_CARD", "双引号字符串转义未闭合"));
            };
            match esc {
                '\\' => out.push('\\'),
                '"' => out.push('"'),
                'n' => out.push('\n'),
                'r' => out.push('\r'),
                't' => out.push('\t'),
                '0' => out.push('\0'),
                'u' => {
                    let mut hex = String::with_capacity(4);
                    for _ in 0..4 {
                        let Some((_, h)) = chars.next() else {
                            return Err(CoreError::new("E_PARSE_CARD", "Unicode 转义不完整"));
                        };
                        hex.push(h);
                    }
                    let code = u32::from_str_radix(&hex, 16)
                        .ok()
                        .and_then(char::from_u32)
                        .ok_or_else(|| CoreError::new("E_PARSE_CARD", "非法 Unicode 转义"))?;
                    out.push(code);
                }
                other => out.push(other),
            }
        } else {
            out.push(ch);
        }
    }
    Err(CoreError::new("E_PARSE_CARD", "双引号字符串未闭合"))
}

fn parse_single_quoted(input: &str) -> Result<(String, usize), CoreError> {
    let bytes = input.as_bytes();
    if !bytes.starts_with(b"'") {
        return Err(CoreError::new("E_PARSE_CARD", "单引号字符串格式非法"));
    }
    let mut out = String::new();
    let mut i = 1;
    while i < input.len() {
        let ch = input[i..].chars().next().unwrap();
        if ch == '\'' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                out.push('\'');
                i += 2;
                continue;
            }
            return Ok((out, i + 1));
        }
        out.push(ch);
        i += ch.len_utf8();
    }
    Err(CoreError::new("E_PARSE_CARD", "单引号字符串未闭合"))
}
