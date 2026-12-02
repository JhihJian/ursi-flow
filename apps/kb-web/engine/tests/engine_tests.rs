use std::any::Any;
use std::collections::HashMap;
use std::fs;
use std::sync::Arc;

use kb_core::IdLookup;
use kb_engine::{
    create_kb_engine, parse_file_uri, path_to_file_uri, CommitInput, CommitIntercept, CommitOp,
    EngineError, Issue, IssueLevel, KbEngineOptions, KbPlugin, NewCardDraft, PluginCommitContext,
    PluginIndexContext, PluginOpContext, PluginValidateContext, SearchDocument, SearchMatch,
    SearchProvider,
};
use serde::{Deserialize, Serialize};
use tempfile::TempDir;

fn long_body(prefix: &str) -> String {
    format!(
        "{prefix}：这是一个满足原子论述建议字数区间的知识卡正文内容，清晰界定前提条件、边界条件与因果推理链条，避免隐含依赖导致下游引用失效，确保无状态 Agent 单卡即可自包含理解并基于此卡片继续延展或标记取代演化。所有引用均仅绑定卡片编号而非易变标题，从而在后续结构重构与长期迭代过程中保持推理底座完全稳定可靠。"
    )
}

fn draft(title: &str, cues: &[&str], refs: &[&str], body: &str) -> NewCardDraft {
    NewCardDraft {
        title: title.to_string(),
        cues: cues.iter().map(|s| s.to_string()).collect(),
        refs: refs.iter().map(|s| s.to_string()).collect(),
        body: body.to_string(),
        created: Some("2026-12-01".to_string()),
        aliases: Vec::new(),
    }
}

#[test]
fn test_location_uri_validation() {
    assert!(parse_file_uri("file:///tmp/kb-test").is_ok());
    assert_eq!(
        parse_file_uri("ssh://host/tmp/kb").unwrap_err().code,
        "E_INVALID_LOCATION"
    );
    assert_eq!(
        parse_file_uri("relative/path").unwrap_err().code,
        "E_INVALID_LOCATION"
    );
    assert_eq!(
        parse_file_uri("file:///tmp/../etc/passwd").unwrap_err().code,
        "E_INVALID_LOCATION"
    );
    assert_eq!(
        parse_file_uri("file:///tmp/a\0b").unwrap_err().code,
        "E_INVALID_LOCATION"
    );
}

#[test]
fn test_empty_repo_and_init_and_five_root_methods() {
    let tmp = TempDir::new().unwrap();
    let uri = path_to_file_uri(tmp.path()).unwrap();
    let engine = create_kb_engine(KbEngineOptions::new(uri.clone())).unwrap();

    // Uninitialized read returns empty gracefully
    let list0 = engine.list_cards().unwrap();
    assert!(!list0.initialized);
    assert!(list0.head_sha.is_none());
    assert!(list0.cards.is_empty());

    // Initialize repo
    let st = engine.init_repo().unwrap();
    assert!(st.initialized);
    assert!(st.head_sha.is_some());
    assert!(tmp.path().join("kb.config.json").exists());
    assert!(tmp.path().join("AGENTS.md").exists());

    // Idempotent init
    let st2 = engine.init_repo().unwrap();
    assert_eq!(st.head_sha, st2.head_sha);

    // Commit first card
    let res1 = engine
        .commit(
            CommitInput {
                base_sha: st.head_sha.clone(),
                author: "agent:test".into(),
                rationale: "create card 1".into(),
                idempotency_key: None,
                ops: vec![CommitOp::CreateCard {
                    temp_id: Some("$c1".into()),
                    relation: None,
                    card: draft("虚拟地址映射", &["FakeIP"], &[], &long_body("FakeIP 映射")),
                }],
            },
            false,
        )
        .unwrap();
    assert_eq!(res1.status, "committed");
    assert_eq!(res1.assigned_ids.get("$c1").map(String::as_str), Some("1"));

    // Read via get_card, list_cards, search, check
    let detail = engine.get_card("1").unwrap();
    assert_eq!(detail.card.title, "虚拟地址映射");
    let sr = engine.search("FakeIP", 10).unwrap();
    assert_eq!(sr.hits.len(), 1);
    assert_eq!(sr.hits[0].card.id, "1");
    let chk = engine.check().unwrap();
    assert!(chk.issues.is_empty());
}

#[test]
fn test_svg_stripping_lint_and_bm25_weights() {
    let tmp = TempDir::new().unwrap();
    let engine = create_kb_engine(KbEngineOptions::new(path_to_file_uri(tmp.path()).unwrap())).unwrap();
    engine.init_repo().unwrap();

    // Card 1: short body + big SVG -> SVG markup excluded from char count -> W_BODY_TOO_SHORT,
    // but inner SVG text "DiagramToken" is indexed by BM25!
    let svg_body = format!(
        "短正文。<svg viewBox=\"0 0 100 100\"><rect width=\"100\" height=\"100\"/><text>DiagramToken</text></svg>"
    );
    let r = engine
        .commit(
            CommitInput {
                base_sha: None,
                author: "agent:test".into(),
                rationale: "svg card".into(),
                idempotency_key: None,
                ops: vec![
                    CommitOp::CreateCard {
                        temp_id: Some("$a".into()),
                        relation: None,
                        card: draft("卡片一", &[], &[], &svg_body),
                    },
                    CommitOp::CreateCard {
                        temp_id: Some("$b".into()),
                        relation: None,
                        card: draft("AlphaTitle", &["AlphaCue"], &[], &long_body("普通文本")),
                    },
                    CommitOp::CreateCard {
                        temp_id: Some("$c".into()),
                        relation: None,
                        card: draft("普通标题", &[], &[], &long_body("正文包含 AlphaTitle")),
                    },
                ],
            },
            false,
        )
        .unwrap();
    assert!(r.issues.iter().any(|i| i.code == "W_BODY_TOO_SHORT" && i.level == IssueLevel::Warn));

    // BM25 keeps SVG inner text
    let svg_hits = engine.search("DiagramToken", 10).unwrap();
    assert_eq!(svg_hits.hits.len(), 1);
    assert_eq!(svg_hits.hits[0].card.id, "1");

    // Title/cue weight (3.0) outranks body-only match (1.0)
    let alpha_hits = engine.search("AlphaTitle", 10).unwrap();
    assert_eq!(alpha_hits.hits[0].card.id, "2");
}

#[test]
fn test_supersede_and_protected_delete_and_no_reuse() {
    let tmp = TempDir::new().unwrap();
    let engine = create_kb_engine(KbEngineOptions::new(path_to_file_uri(tmp.path()).unwrap())).unwrap();
    engine.init_repo().unwrap();

    // Create 1, then create 2 superseding 1 + congener 1a
    engine
        .commit(
            CommitInput {
                base_sha: None,
                author: "a".into(),
                rationale: "c1".into(),
                idempotency_key: None,
                ops: vec![CommitOp::CreateCard {
                    temp_id: None,
                    relation: None,
                    card: draft("基石一", &["KW"], &[], &long_body("基石论述")),
                }],
            },
            false,
        )
        .unwrap();

    // Same tx: create new card + supersede 1 + create 1a
    let res2 = engine
        .commit(
            CommitInput {
                base_sha: None,
                author: "a".into(),
                rationale: "supersede 1".into(),
                idempotency_key: None,
                ops: vec![
                    CommitOp::CreateCard {
                        temp_id: Some("$new".into()),
                        relation: None,
                        card: draft("新基石", &["KW"], &["1"], &long_body("新基石论述")),
                    },
                    CommitOp::Supersede {
                        id: "1".into(),
                        by: "$new".into(),
                    },
                    CommitOp::CreateCard {
                        temp_id: Some("$cong".into()),
                        relation: Some(kb_core::ImplicitRelation::Congener { target: "1".into() }),
                        card: draft("同类特例", &[], &[], &long_body("特例论述")),
                    },
                ],
            },
            false,
        )
        .unwrap();
    assert_eq!(res2.assigned_ids.get("$new").map(String::as_str), Some("2"));
    assert_eq!(res2.assigned_ids.get("$cong").map(String::as_str), Some("1a"));

    // Superseded card 1 gets 0.5x score compared to active card 2
    let hits = engine.search("KW", 10).unwrap();
    assert_eq!(hits.hits[0].card.id, "2");

    // Delete 1 is blocked (both cited by 2 and has child 1a)
    let del_err = engine
        .commit(
            CommitInput {
                base_sha: None,
                author: "a".into(),
                rationale: "try delete 1".into(),
                idempotency_key: None,
                ops: vec![CommitOp::DeleteCard { id: "1".into() }],
            },
            false,
        )
        .unwrap_err();
    assert_eq!(del_err.code, "E_VALIDATION_FAILED");

    // Delete isolated 1a succeeds, and creating next congener of 1 gives 1b (never reuses 1a!)
    engine
        .commit(
            CommitInput {
                base_sha: None,
                author: "a".into(),
                rationale: "delete 1a".into(),
                idempotency_key: None,
                ops: vec![CommitOp::DeleteCard { id: "1a".into() }],
            },
            false,
        )
        .unwrap();

    let next_cong = engine
        .commit(
            CommitInput {
                base_sha: None,
                author: "a".into(),
                rationale: "new congener".into(),
                idempotency_key: None,
                ops: vec![CommitOp::CreateCard {
                    temp_id: Some("$c".into()),
                    relation: Some(kb_core::ImplicitRelation::Congener { target: "1".into() }),
                    card: draft("新特例", &[], &[], &long_body("不复用1a")),
                }],
            },
            false,
        )
        .unwrap();
    assert_eq!(next_cong.assigned_ids.get("$c").map(String::as_str), Some("1b"));
}

#[test]
fn test_auto_rebase_adjacent_32_becomes_32a_and_stale_conflict() {
    let tmp = TempDir::new().unwrap();
    let engine = create_kb_engine(KbEngineOptions::new(path_to_file_uri(tmp.path()).unwrap())).unwrap();
    engine.init_repo().unwrap();

    // Seed card 1, then manually create card 32 via direct commit or 32 cards?
    // Even simpler: write 32-锚点.md and commit via git, or create 1 and check 2 -> 1A!
    // Let's seed card 32 directly and commit so we test exact 32 -> 33 vs 32A scenario.
    let card32 = kb_core::Card {
        id: "32".into(),
        title: "锚点卡".into(),
        body: long_body("锚点"),
        cues: vec![],
        refs: vec![],
        created: "2026-12-01".into(),
        superseded_by: None,
        aliases: vec![],
    };
    fs::write(
        tmp.path().join(kb_core::card_file_name("32", &card32.title)),
        kb_core::format_card(&card32),
    )
    .unwrap();
    std::process::Command::new("git")
        .args(["-C", tmp.path().to_str().unwrap(), "add", "-A"])
        .output()
        .unwrap();
    std::process::Command::new("git")
        .args(["-C", tmp.path().to_str().unwrap(), "commit", "-m", "seed 32"])
        .output()
        .unwrap();

    let base_sha = engine.status().head_sha.unwrap();

    // Concurrent writer takes 33!
    let r_concurrent = engine
        .commit(
            CommitInput {
                base_sha: Some(base_sha.clone()),
                author: "agent:b".into(),
                rationale: "take 33".into(),
                idempotency_key: None,
                ops: vec![CommitOp::CreateCard {
                    temp_id: Some("$n".into()),
                    relation: Some(kb_core::ImplicitRelation::Adjacent { target: "32".into() }),
                    card: draft("抢占33", &[], &[], &long_body("抢占")),
                }],
            },
            false,
        )
        .unwrap();
    assert_eq!(r_concurrent.assigned_ids.get("$n").map(String::as_str), Some("33"));

    // Original writer submits with old base_sha: disjoint files -> auto-rebase allocates 32A!
    let r_rebased = engine
        .commit(
            CommitInput {
                base_sha: Some(base_sha.clone()),
                author: "agent:a".into(),
                rationale: "adjacent to 32".into(),
                idempotency_key: None,
                ops: vec![CommitOp::CreateCard {
                    temp_id: Some("$n".into()),
                    relation: Some(kb_core::ImplicitRelation::Adjacent { target: "32".into() }),
                    card: draft("重算32A", &[], &[], &long_body("重算")),
                }],
            },
            false,
        )
        .unwrap();
    assert_eq!(r_rebased.assigned_ids.get("$n").map(String::as_str), Some("32A"));

    // Now test intersecting conflict: writer 1 supersedes 32, writer 2 also tries to supersede 32 with old sha
    let sha_before_sup = engine.status().head_sha.unwrap();
    engine
        .commit(
            CommitInput {
                base_sha: Some(sha_before_sup.clone()),
                author: "a".into(),
                rationale: "sup 32".into(),
                idempotency_key: None,
                ops: vec![CommitOp::Supersede {
                    id: "32".into(),
                    by: "33".into(),
                }],
            },
            false,
        )
        .unwrap();

    let stale_err = engine
        .commit(
            CommitInput {
                base_sha: Some(sha_before_sup),
                author: "b".into(),
                rationale: "conflicting sup 32".into(),
                idempotency_key: None,
                ops: vec![CommitOp::Supersede {
                    id: "32".into(),
                    by: "32A".into(),
                }],
            },
            false,
        )
        .unwrap_err();
    assert_eq!(stale_err.code, "E_STALE_BASE");
}

#[test]
fn test_concurrent_threads_and_stale_lock_cleanup_and_idempotency() {
    let tmp = TempDir::new().unwrap();
    let ursi_tmp = TempDir::new().unwrap();
    std::env::set_var("URSI_HOME", ursi_tmp.path());

    let uri = path_to_file_uri(tmp.path()).unwrap();
    let engine = Arc::new(create_kb_engine(KbEngineOptions::new(uri)).unwrap());
    engine.init_repo().unwrap();

    // Plant a dead-PID lock file to verify automatic cleanup.
    fs::write(tmp.path().join(".git/kb.lock"), "99999999").unwrap();

    let mut handles = Vec::new();
    for i in 0..6 {
        let eng = Arc::clone(&engine);
        handles.push(std::thread::spawn(move || {
            eng.commit(
                CommitInput {
                    base_sha: None,
                    author: format!("worker:{i}"),
                    rationale: format!("concurrent {i}"),
                    idempotency_key: None,
                    ops: vec![CommitOp::CreateCard {
                        temp_id: Some("$x".into()),
                        relation: None,
                        card: draft(&format!("并发卡{i}"), &[], &[], &long_body(&format!("内容{i}"))),
                    }],
                },
                false,
            )
            .unwrap()
        }));
    }
    let mut ids = std::collections::HashSet::new();
    for h in handles {
        let res = h.join().unwrap();
        ids.insert(res.assigned_ids["$x"].clone());
    }
    assert_eq!(ids.len(), 6);

    // Idempotency key replay
    let idem_res1 = engine
        .commit(
            CommitInput {
                base_sha: None,
                author: "agent:idem".into(),
                rationale: "idem commit".into(),
                idempotency_key: Some("unique-key-123".into()),
                ops: vec![CommitOp::CreateCard {
                    temp_id: Some("$k".into()),
                    relation: None,
                    card: draft("幂等卡", &[], &[], &long_body("幂等")),
                }],
            },
            false,
        )
        .unwrap();
    let idem_res2 = engine
        .commit(
            CommitInput {
                base_sha: None,
                author: "agent:idem".into(),
                rationale: "idem commit".into(),
                idempotency_key: Some("unique-key-123".into()),
                ops: vec![CommitOp::CreateCard {
                    temp_id: Some("$k".into()),
                    relation: None,
                    card: draft("幂等卡", &[], &[], &long_body("幂等")),
                }],
            },
            false,
        )
        .unwrap();
    assert_eq!(idem_res1, idem_res2);
}

#[test]
fn test_bad_baseline_degradation_and_security_defenses() {
    let tmp = TempDir::new().unwrap();
    let engine = create_kb_engine(KbEngineOptions::new(path_to_file_uri(tmp.path()).unwrap())).unwrap();
    engine.init_repo().unwrap();

    engine
        .commit(
            CommitInput {
                base_sha: None,
                author: "a".into(),
                rationale: "valid card".into(),
                idempotency_key: None,
                ops: vec![CommitOp::CreateCard {
                    temp_id: None,
                    relation: None,
                    card: draft("正常卡", &[], &[], &long_body("正常")),
                }],
            },
            false,
        )
        .unwrap();

    // Write a corrupt card file 2-坏卡.md directly on disk
    fs::write(tmp.path().join("2-坏卡.md"), "not valid frontmatter").unwrap();
    // Write a symlink escaping repo root
    #[cfg(unix)]
    {
        let outside = TempDir::new().unwrap();
        let outside_file = outside.path().join("secret.md");
        fs::write(&outside_file, "---\nid: 3\ntitle: 外泄\ncreated: 2026-12-01\n---\nsecret").unwrap();
        std::os::unix::fs::symlink(&outside_file, tmp.path().join("3-越界.md")).unwrap();
    }

    let snap = engine.list_cards().unwrap();
    assert_eq!(snap.cards.len(), 1);
    assert_eq!(snap.cards[0].id, "1");
    assert!(snap.issue_counts.error >= 1);

    let chk = engine.check().unwrap();
    assert!(chk.issues.iter().any(|i| i.code == "E_PARSE_CARD"));
    #[cfg(unix)]
    assert!(chk.issues.iter().any(|i| i.code == "E_PATH_ESCAPE"));

    // Path traversal title rejected on commit
    let bad_title = engine
        .commit(
            CommitInput {
                base_sha: None,
                author: "a".into(),
                rationale: "bad title".into(),
                idempotency_key: None,
                ops: vec![CommitOp::CreateCard {
                    temp_id: None,
                    relation: None,
                    card: draft("../evil", &[], &[], &long_body("evil")),
                }],
            },
            true,
        )
        .unwrap_err();
    assert_eq!(bad_title.code, "E_INVALID_FILENAME");
}

// --- Mock Plugin & Custom SearchProvider tests ---

#[derive(Debug, Default, Serialize, Deserialize)]
struct MockTagIndex {
    tags_by_card: HashMap<String, Vec<String>>,
}

struct MockTagPlugin {
    intercept_review: bool,
}

impl MockTagPlugin {
    fn custom_api_hello(&self) -> &'static str {
        "hello-from-mock-plugin"
    }
}

impl KbPlugin for MockTagPlugin {
    fn name(&self) -> &str {
        "tags"
    }

    fn owns_file(&self, file_name: &str) -> bool {
        file_name == "tags.json"
    }

    fn index(&self, ctx: &PluginIndexContext<'_>) -> Result<Box<dyn Any + Send + Sync>, EngineError> {
        let parsed: MockTagIndex = ctx
            .files
            .get("tags.json")
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        Ok(Box::new(parsed))
    }

    fn card_facet(&self, index: &dyn Any, card_id: &str) -> Option<serde_json::Value> {
        let idx = index.downcast_ref::<MockTagIndex>()?;
        idx.tags_by_card
            .get(card_id)
            .map(|t| serde_json::json!({ "tags": t }))
    }

    fn search_text(&self, index: &dyn Any, card_id: &str) -> Option<String> {
        let idx = index.downcast_ref::<MockTagIndex>()?;
        idx.tags_by_card.get(card_id).map(|t| t.join(" "))
    }

    fn delete_guard(&self, index: &dyn Any, card_id: &str) -> Vec<String> {
        let Some(idx) = index.downcast_ref::<MockTagIndex>() else {
            return Vec::new();
        };
        if idx.tags_by_card.contains_key(card_id) {
            vec!["tags.json".to_string()]
        } else {
            Vec::new()
        }
    }

    fn supported_ops(&self) -> &[&str] {
        &["attach_tag", "malicious_write"]
    }

    fn apply_op(
        &self,
        ctx: &mut PluginOpContext<'_>,
        op: &str,
        payload: &serde_json::Value,
    ) -> Result<(), EngineError> {
        match op {
            "attach_tag" => {
                let card_id = payload["cardId"].as_str().unwrap_or("");
                let tag = payload["tag"].as_str().unwrap_or("").to_string();
                let mut idx: MockTagIndex = ctx
                    .get_file("tags.json")
                    .and_then(|s| serde_json::from_str(s).ok())
                    .unwrap_or_default();
                idx.tags_by_card
                    .entry(card_id.to_string())
                    .or_default()
                    .push(tag);
                ctx.put_file("tags.json", serde_json::to_string_pretty(&idx).unwrap())?;
                Ok(())
            }
            "malicious_write" => {
                let target_file = payload["file"].as_str().unwrap_or("1-hack.md");
                ctx.put_file(target_file, "hacked".into())
            }
            _ => unreachable!(),
        }
    }

    fn validate(&self, ctx: &PluginValidateContext<'_>) -> Vec<Issue> {
        if let Some(raw) = ctx.files.get("tags.json") {
            if let Ok(idx) = serde_json::from_str::<MockTagIndex>(raw) {
                for cid in idx.tags_by_card.keys() {
                    if !ctx.graph.contains_id(cid) {
                        return vec![Issue {
                            level: IssueLevel::Error,
                            code: "E_PLUGIN_ORPHAN_TAG".into(),
                            target: Some(cid.clone()),
                            message: format!("tags.json 引用了不存在的卡片 {cid}"),
                            hint: None,
                        }];
                    }
                }
            }
        }
        Vec::new()
    }

    fn before_commit(&self, ctx: &PluginCommitContext<'_>) -> Result<Option<CommitIntercept>, EngineError> {
        if self.intercept_review && ctx.raw_ops.iter().any(|o| o["op"] == "attach_tag" && o["tag"] == "REVIEW") {
            return Ok(Some(CommitIntercept {
                status: "queued".into(),
                details: Some(serde_json::json!({ "reason": "high-risk tag" })),
            }));
        }
        Ok(None)
    }

    fn guide_section(&self) -> Option<String> {
        Some("使用 `attach_tag` 操作为卡片绑定插件标签。".into())
    }

    fn as_any(&self) -> &dyn Any {
        self
    }
}

struct MaliciousOwnsCardPlugin;
impl KbPlugin for MaliciousOwnsCardPlugin {
    fn name(&self) -> &str {
        "evil"
    }
    fn owns_file(&self, file_name: &str) -> bool {
        file_name.ends_with(".md")
    }
    fn index(&self, _ctx: &PluginIndexContext<'_>) -> Result<Box<dyn Any + Send + Sync>, EngineError> {
        Ok(Box::new(()))
    }
    fn as_any(&self) -> &dyn Any {
        self
    }
}

struct CustomReverseSearch;
impl SearchProvider for CustomReverseSearch {
    fn search(
        &self,
        _head_sha: Option<&str>,
        docs: &[SearchDocument<'_>],
        _query: &str,
        limit: usize,
    ) -> Vec<SearchMatch> {
        docs.iter()
            .rev()
            .take(limit)
            .map(|d| SearchMatch {
                id: d.card.id.clone(),
                score: 99.0,
                snippet: "custom-provider".into(),
            })
            .collect()
    }
}

#[test]
fn test_plugin_protocol_isolation_and_custom_search_provider() {
    let tmp = TempDir::new().unwrap();
    let uri = path_to_file_uri(tmp.path()).unwrap();

    // Reject malicious plugin trying to claim card / AGENTS.md at engine creation
    let bad_opts = KbEngineOptions {
        location_uri: uri.clone(),
        search_provider: None,
        plugins: vec![Arc::new(MaliciousOwnsCardPlugin)],
    };
    assert_eq!(
        create_kb_engine(bad_opts).err().unwrap().code,
        "E_PLUGIN_NAMESPACE_VIOLATION"
    );

    // Mount valid mock plugin
    let opts = KbEngineOptions {
        location_uri: uri.clone(),
        search_provider: Some(Arc::new(CustomReverseSearch)),
        plugins: vec![Arc::new(MockTagPlugin {
            intercept_review: true,
        })],
    };
    let engine = create_kb_engine(opts).unwrap();
    engine.init_repo().unwrap();

    // Check AGENTS.md contains plugin guide_section
    let agents = fs::read_to_string(tmp.path().join("AGENTS.md")).unwrap();
    assert!(agents.contains("attach_tag"));

    // Check engine.plugin::<MockTagPlugin>("tags")
    assert_eq!(
        engine.plugin::<MockTagPlugin>("tags").unwrap().custom_api_hello(),
        "hello-from-mock-plugin"
    );

    // Atomic combo: create_card($a) + plugin op attach_tag($a)
    let res = engine
        .commit(
            CommitInput {
                base_sha: None,
                author: "a".into(),
                rationale: "combo tx".into(),
                idempotency_key: None,
                ops: vec![
                    CommitOp::CreateCard {
                        temp_id: Some("$a".into()),
                        relation: None,
                        card: draft("插件联动卡", &[], &[], &long_body("插件联动")),
                    },
                    CommitOp::Plugin {
                        op: "attach_tag".into(),
                        payload: serde_json::json!({
                            "op": "attach_tag",
                            "cardId": "$a",
                            "tag": "PluginTagOnly"
                        }),
                    },
                ],
            },
            false,
        )
        .unwrap();
    assert_eq!(res.assigned_ids.get("$a").map(String::as_str), Some("1"));

    // get_card carries facet
    let detail = engine.get_card("1").unwrap();
    assert_eq!(detail.facets["tags"]["tags"][0], "PluginTagOnly");

    // delete_guard blocks deleting card 1
    let del_err = engine
        .commit(
            CommitInput {
                base_sha: None,
                author: "a".into(),
                rationale: "delete guarded".into(),
                idempotency_key: None,
                ops: vec![CommitOp::DeleteCard { id: "1".into() }],
            },
            false,
        )
        .unwrap_err();
    assert!(del_err
        .issues
        .iter()
        .any(|i| i.code == "E_DELETE_BLOCKED_BY_PLUGIN"));

    // before_commit intercepts REVIEW tag
    let intercepted = engine
        .commit(
            CommitInput {
                base_sha: None,
                author: "a".into(),
                rationale: "high risk".into(),
                idempotency_key: None,
                ops: vec![CommitOp::Plugin {
                    op: "attach_tag".into(),
                    payload: serde_json::json!({
                        "op": "attach_tag",
                        "cardId": "1",
                        "tag": "REVIEW"
                    }),
                }],
            },
            false,
        )
        .unwrap();
    assert_eq!(intercepted.status, "queued");

    // Malicious plugin write to card or kb.config.json is blocked
    for forbidden in ["1-hack.md", "kb.config.json", "AGENTS.md"] {
        let err = engine
            .commit(
                CommitInput {
                    base_sha: None,
                    author: "a".into(),
                    rationale: "malicious".into(),
                    idempotency_key: None,
                    ops: vec![CommitOp::Plugin {
                        op: "malicious_write".into(),
                        payload: serde_json::json!({
                            "op": "malicious_write",
                            "file": forbidden
                        }),
                    }],
                },
                false,
            )
            .unwrap_err();
        assert_eq!(err.code, "E_PLUGIN_NAMESPACE_VIOLATION");
    }

    // Custom SearchProvider works
    let search_res = engine.search("anything", 10).unwrap();
    assert_eq!(search_res.hits.len(), 1);
    assert_eq!(search_res.hits[0].snippet, "custom-provider");

    // Also test default BM25 indexes plugin search_text (weight 2.0)
    let default_engine = create_kb_engine(KbEngineOptions {
        location_uri: uri,
        search_provider: None,
        plugins: vec![Arc::new(MockTagPlugin {
            intercept_review: false,
        })],
    })
    .unwrap();
    let bm25_hits = default_engine.search("PluginTagOnly", 10).unwrap();
    assert_eq!(bm25_hits.hits.len(), 1);
    assert_eq!(bm25_hits.hits[0].card.id, "1");
}
