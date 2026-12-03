use kb_core::{Card, CardGraph};
use serde::{Deserialize, Serialize};

use crate::error::{Issue, IssueLevel};
use crate::search::strip_svg_blocks_for_count;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KbConfig {
    #[serde(default = "default_title_max_chars")]
    pub title_max_chars: usize,
    #[serde(default = "default_body_min_chars")]
    pub body_min_chars: usize,
    #[serde(default = "default_body_max_chars")]
    pub body_max_chars: usize,
    #[serde(default = "default_max_svgs")]
    pub max_svgs: usize,
    #[serde(default = "default_warn_superseded_ref")]
    pub warn_superseded_ref: bool,
}

fn default_title_max_chars() -> usize {
    12
}
fn default_body_min_chars() -> usize {
    150
}
fn default_body_max_chars() -> usize {
    350
}
fn default_max_svgs() -> usize {
    1
}
fn default_warn_superseded_ref() -> bool {
    true
}

impl Default for KbConfig {
    fn default() -> Self {
        Self {
            title_max_chars: default_title_max_chars(),
            body_min_chars: default_body_min_chars(),
            body_max_chars: default_body_max_chars(),
            max_svgs: default_max_svgs(),
            warn_superseded_ref: default_warn_superseded_ref(),
        }
    }
}

fn is_cjk(c: char) -> bool {
    matches!(c as u32,
        0x2E80..=0x9FFF | 0xAC00..=0xD7AF | 0xF900..=0xFAFF | 0xFF00..=0xFFEF | 0x3000..=0x303F | 0x20000..=0x2FA1F)
}

/// Title length: each CJK char counts as one; a run of non-CJK chars
/// (an English word, split by whitespace) counts as one.
pub fn count_title_units(title: &str) -> usize {
    let mut n = 0;
    let mut in_word = false;
    for c in title.chars() {
        if c.is_whitespace() {
            in_word = false;
        } else if is_cjk(c) {
            n += 1;
            in_word = false;
        } else if !in_word {
            n += 1;
            in_word = true;
        }
    }
    n
}

/// Counts `<svg` occurrences (case-insensitive) in card body.
pub fn count_svgs(body: &str) -> usize {
    let lower = body.to_ascii_lowercase();
    lower.match_indices("<svg").count()
}

/// Produces non-blocking style warnings (`warn`) for a single card against `KbConfig` and `CardGraph`.
pub fn lint_card(card: &Card, graph: &CardGraph, config: &KbConfig) -> Vec<Issue> {
    let mut issues = Vec::new();

    let title_len = count_title_units(&card.title);
    if title_len > config.title_max_chars {
        issues.push(Issue {
            level: IssueLevel::Warn,
            code: "W_TITLE_TOO_LONG".to_string(),
            target: Some(card.id.clone()),
            message: format!(
                "标题字数 {title_len} 超过建议上限 {}",
                config.title_max_chars
            ),
            hint: Some(format!("精简标题至 {} 字以内", config.title_max_chars)),
        });
    }

    let svg_count = count_svgs(&card.body);
    if svg_count > config.max_svgs {
        issues.push(Issue {
            level: IssueLevel::Warn,
            code: "W_TOO_MANY_SVGS".to_string(),
            target: Some(card.id.clone()),
            message: format!("内嵌 SVG 数量 {svg_count} 超过建议上限 {}", config.max_svgs),
            hint: Some("每张原子卡片最多保留 1 张关键示意图".to_string()),
        });
    }

    let stripped_body = strip_svg_blocks_for_count(&card.body);
    let body_chars = stripped_body.chars().filter(|c| !c.is_whitespace()).count();
    if body_chars < config.body_min_chars {
        issues.push(Issue {
            level: IssueLevel::Warn,
            code: "W_BODY_TOO_SHORT".to_string(),
            target: Some(card.id.clone()),
            message: format!(
                "正文字数 {body_chars} 低于建议下限 {}",
                config.body_min_chars
            ),
            hint: Some("补充前提条件与因果边界使论述自包含".to_string()),
        });
    } else if body_chars > config.body_max_chars {
        issues.push(Issue {
            level: IssueLevel::Warn,
            code: "W_BODY_TOO_LONG".to_string(),
            target: Some(card.id.clone()),
            message: format!(
                "正文字数 {body_chars} 超过建议上限 {}",
                config.body_max_chars
            ),
            hint: Some("考虑将多概念论述拆分为相邻卡或同类实例卡".to_string()),
        });
    }

    if config.warn_superseded_ref && card.superseded_by.is_none() {
        for r in &card.refs {
            if let Some(target_card) = graph.get(r) {
                if let Some(new_id) = &target_card.superseded_by {
                    issues.push(Issue {
                        level: IssueLevel::Warn,
                        code: "W_SUPERSEDED_REF".to_string(),
                        target: Some(card.id.clone()),
                        message: format!("卡片引用了已被 {new_id} 取代的旧卡 {r}"),
                        hint: Some(format!("评估是否需立新卡取代 {} 并更新引用至 {new_id}", card.id)),
                    });
                }
            }
        }
    }

    issues
}

/// Deterministically renders `AGENTS.md` from `KbConfig` and mounted plugin guide sections.
pub fn render_agents_md(config: &KbConfig, plugin_sections: &[(String, String)]) -> String {
    let mut out = String::new();
    out.push_str("# 卡片盒知识库写作与操作规范（自动生成）\n\n");
    out.push_str("> 本文件由 `kb-engine` 根据 `kb.config.json` 与已挂载插件同源生成，请勿手改。\n\n");
    out.push_str("## 1. 卡片不可变性与关系选择\n\n");
    out.push_str("- **入库即不可变**：知识卡一经提交不可原地修改标题、正文、`cues` 或 `refs`；认知演进请新建卡片并通过 `supersede` 标记旧卡。\n");
    out.push_str("- **两段式编号 `D[A-Z]*[a-z]?`**：\n");
    out.push_str("  - 默认新建：分配全局递增值 `max(root) + 1`。\n");
    out.push_str("  - `congener`（同类实例/特例）：在目标主干后追加小写 `a–z`（如 `32a`）。\n");
    out.push_str("  - `adjacent`（相邻延伸）：优先取 `D+1`，被占或已含大写分支时追加大写 `A–Z`（如 `32A`）。\n");
    out.push_str("- **显式引文 `refs` 与内联 `[[id]]`**：仅填写现存卡片编号。\n\n");

    out.push_str("## 2. 建议篇幅规范（来自 `kb.config.json`）\n\n");
    out.push_str(&format!("- 标题建议不超过 **{}** 字（英文单词按空格分隔，每词算一字）。\n", config.title_max_chars));
    out.push_str(&format!(
        "- 剥离 `<svg>...</svg>` 后的正文建议 **{}–{}** 字。\n",
        config.body_min_chars, config.body_max_chars
    ));
    out.push_str(&format!(
        "- 单卡最多内嵌 **{}** 张 `<svg>` 示意图（单张 `<svg>` 不计入正文字数）。\n\n",
        config.max_svgs
    ));

    out.push_str("## 3. `kb` 命令行闭环\n\n");
    out.push_str("1. `kb search <query> [--limit n]`：检索现有知识卡及隐含邻域、引文脉络。\n");
    out.push_str("2. `kb show <id>`：读取单卡全文、`congeners`、`adjacents`、`links` 与插件切面。\n");
    out.push_str("3. `kb check`：检查全库图公理与规范提示。\n");
    out.push_str("4. `kb submit --author <author> --rationale <reason> --dry-run --ops-json <file|->`：试运行预检与编号预览。\n");
    out.push_str("5. `kb submit --author <author> --rationale <reason> --ops-json <file|->`：正式提交入库。\n");

    for (plugin_name, section) in plugin_sections {
        out.push_str(&format!("\n## 插件：{plugin_name}\n\n"));
        out.push_str(section.trim());
        out.push('\n');
    }

    out
}

#[cfg(test)]
mod title_tests {
    use super::count_title_units;
    #[test]
    fn counts_words_and_cjk() {
        assert_eq!(count_title_units("虚拟地址映射"), 6);
        assert_eq!(count_title_units("FakeIP 与 DNS cache"), 4);
        assert_eq!(count_title_units("a  b\tc"), 3);
    }
}
