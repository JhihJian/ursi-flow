use std::collections::HashSet;

use kb_core::{
    allocate_id, card_file_name, extract_mentions, format_card, neighbors, parse_card, parse_id,
    validate_file_name, Card, CardGraph, CountingLookup, GraphMutation, ImplicitRelation,
};

fn make_card(id: &str, title: &str, refs: &[&str], body: &str) -> Card {
    Card {
        id: id.to_string(),
        title: title.to_string(),
        body: body.to_string(),
        cues: vec!["Cue1".to_string(), "198.18.0.0/15".to_string()],
        refs: refs.iter().map(|s| s.to_string()).collect(),
        created: "2026-12-01".to_string(),
        superseded_by: None,
        aliases: Vec::new(),
    }
}

#[test]
fn test_card_roundtrip_and_quoted_id_compat() {
    let card = Card {
        id: "32Fa".to_string(),
        title: "标题: 含 \"引号\" #标签 & [括号]".to_string(),
        body: "第一段正文。\n\n```rust\nlet x = \"[[999]]\";\n```\n\n引用 [[19]] 结束。".to_string(),
        cues: vec!["FakeIP".to_string(), "a: b".to_string()],
        refs: vec!["19".to_string(), "31".to_string()],
        created: "2026-12-01".to_string(),
        superseded_by: Some("33".to_string()),
        aliases: vec!["old-32".to_string()],
    };
    let md = format_card(&card);
    let parsed = parse_card(&md).expect("roundtrip parse must succeed");
    assert_eq!(card, parsed);

    // Empty body roundtrip
    let empty_body = make_card("1", "空正文", &[], "");
    assert_eq!(parse_card(&format_card(&empty_body)).unwrap(), empty_body);

    // Leading newline in body roundtrip
    let leading_nl = make_card("2", "换行开头", &[], "\n第一行");
    assert_eq!(parse_card(&format_card(&leading_nl)).unwrap(), leading_nl);

    // Bare vs quoted id & block list YAML compatibility
    let bare_and_block = "---\nid: \"32\"\ntitle: 虚拟地址映射\ncues:\n  - FakeIP\n  - \"198.18.0.0/15\"\nrefs:\n  - 19\ncreated: 2026-12-01\nsupersededBy: 33\n---\n正文内容";
    let parsed2 = parse_card(bare_and_block).unwrap();
    assert_eq!(parsed2.id, "32");
    assert_eq!(parsed2.title, "虚拟地址映射");
    assert_eq!(parsed2.cues, vec!["FakeIP", "198.18.0.0/15"]);
    assert_eq!(parsed2.refs, vec!["19"]);
    assert_eq!(parsed2.superseded_by.as_deref(), Some("33"));
    assert_eq!(parsed2.body, "正文内容");
}

#[test]
fn test_parse_card_errors() {
    assert_eq!(parse_card("no frontmatter").unwrap_err().code, "E_PARSE_CARD");
    assert_eq!(
        parse_card("---\ntitle: 缺ID\ncreated: 2026-12-01\n---\n").unwrap_err().code,
        "E_PARSE_CARD"
    );
    assert_eq!(
        parse_card("---\nid: S1\ntitle: 结构卡\ncreated: 2026-12-01\n---\n")
            .unwrap_err()
            .code,
        "E_INVALID_ID"
    );
}

#[test]
fn test_nfc_and_filename_safety() {
    let nfd = "cafe\u{0301}";
    let fname = card_file_name("32", nfd);
    assert_eq!(fname, "32-caf\u{00e9}.md");
    assert!(validate_file_name(&fname).is_ok());
    assert!(validate_file_name("../evil.md").is_err());
    assert!(validate_file_name("a/b.md").is_err());
    assert!(validate_file_name("a\\b.md").is_err());
    assert!(validate_file_name("a\0b.md").is_err());
}

#[test]
fn test_parse_id_and_allocate_id() {
    assert!(parse_id("32").is_some());
    assert!(parse_id("32a").is_some());
    assert!(parse_id("32F").is_some());
    let p = parse_id("32FAa").unwrap();
    assert_eq!(p.root, 32);
    assert_eq!(p.stem, "32FA");
    assert_eq!(p.adj, "FA");
    assert_eq!(p.cong, Some('a'));

    // Reject invalid IDs
    for bad in ["", "0", "01", "S1", "32aa", "32aA", "32-1", "a32"] {
        assert!(parse_id(bad).is_none(), "expected None for {bad}");
    }

    // Allocation rules
    let mut used: HashSet<String> = HashSet::new();
    assert_eq!(allocate_id(&used, None).unwrap(), "1");

    used.insert("32".into());
    // 33 free -> adjacent(32) == 33
    assert_eq!(
        allocate_id(&used, Some(&ImplicitRelation::Adjacent { target: "32".into() })).unwrap(),
        "33"
    );
    used.insert("33".into());
    // 33 taken -> adjacent(32) == 32A
    assert_eq!(
        allocate_id(&used, Some(&ImplicitRelation::Adjacent { target: "32".into() })).unwrap(),
        "32A"
    );
    used.insert("32A".into());
    assert_eq!(
        allocate_id(&used, Some(&ImplicitRelation::Adjacent { target: "32".into() })).unwrap(),
        "32B"
    );
    used.insert("32F".into());
    assert_eq!(
        allocate_id(&used, Some(&ImplicitRelation::Adjacent { target: "32F".into() })).unwrap(),
        "32FA"
    );
    assert_eq!(
        allocate_id(&used, Some(&ImplicitRelation::Congener { target: "32".into() })).unwrap(),
        "32a"
    );
    used.insert("32a".into());
    assert_eq!(
        allocate_id(&used, Some(&ImplicitRelation::Congener { target: "32a".into() })).unwrap(),
        "32b"
    );
    assert_eq!(
        allocate_id(&used, Some(&ImplicitRelation::Congener { target: "32F".into() })).unwrap(),
        "32Fa"
    );

    // Exhaustion errors
    for c in 'a'..='z' {
        used.insert(format!("5{c}"));
    }
    assert_eq!(
        allocate_id(&used, Some(&ImplicitRelation::Congener { target: "5".into() }))
            .unwrap_err()
            .code,
        "E_CONGENER_EXHAUSTED"
    );
    used.insert("6".into());
    for c in 'A'..='Z' {
        used.insert(format!("5{c}"));
    }
    assert_eq!(
        allocate_id(&used, Some(&ImplicitRelation::Adjacent { target: "5".into() }))
            .unwrap_err()
            .code,
        "E_ADJACENT_EXHAUSTED"
    );
}

#[test]
fn test_neighbors_32_and_32f() {
    let existing: HashSet<String> = [
        "30", "31", "32", "32a", "32b", "32A", "32F", "32FA", "32Fa", "33", "34", "99",
    ]
    .into_iter()
    .map(String::from)
    .collect();

    let n32 = neighbors(&existing, "32").unwrap();
    assert_eq!(n32.congeners, vec!["32a", "32b"]);
    assert_eq!(n32.adjacents, vec!["31", "32A", "32F", "33"]);

    let n32f = neighbors(&existing, "32F").unwrap();
    assert_eq!(n32f.congeners, vec!["32Fa"]);
    assert_eq!(n32f.adjacents, vec!["31", "32", "32A", "32FA", "33"]);
}

#[test]
fn test_extract_mentions_ignores_code_blocks() {
    let body = "Hello [[1]]\n```md\n[[999]]\n```\nInline `[[888]]` and ``[[777]]`` then [[2]] and [[1]].";
    assert_eq!(extract_mentions(body), vec!["1", "2"]);
}

#[test]
fn test_graph_axioms_and_cycles() {
    let c1 = make_card("1", "Card 1", &[], "text");
    let c2 = make_card("2", "Card 2", &["1"], "see [[1]]");
    let c3 = make_card("3", "Card 3", &[], "");
    let (mut graph, errs) = CardGraph::from_cards(vec![c1, c2, c3]);
    assert!(errs.is_empty());

    let links1 = graph.links("1").unwrap();
    assert_eq!(links1.cited_by, vec!["2"]);

    // Self-ref & broken ref
    let bad_self = make_card("4", "Self", &["4"], "[[4]]");
    let e_self = graph.check_graph(&GraphMutation::Insert(&bad_self));
    assert!(e_self.iter().any(|e| e.code == "E_SELF_REF"));

    let bad_ref = make_card("4", "Broken", &["999"], "[[888]]");
    let e_ref = graph.check_graph(&GraphMutation::Insert(&bad_ref));
    assert_eq!(e_ref.len(), 2);
    assert!(e_ref.iter().all(|e| e.code == "E_BROKEN_REF"));

    // Multi-hop supersede cycle: 1 -> 2 -> 3, then attempt 3 -> 1
    graph.supersede_card("1", "2").unwrap();
    graph.supersede_card("2", "3").unwrap();
    let cyc_errs = graph.check_graph(&GraphMutation::Supersede { id: "3", by: "1" });
    assert_eq!(cyc_errs.len(), 1);
    assert_eq!(cyc_errs[0].code, "E_SUPERSEDE_CYCLE");

    // Duplicate supersede blocked
    let dup_errs = graph.check_graph(&GraphMutation::Supersede { id: "1", by: "3" });
    assert_eq!(dup_errs[0].code, "E_ALREADY_SUPERSEDED");

    // Cold start detects existing cycle A -> B -> A
    let mut a = make_card("10", "A", &[], "");
    a.superseded_by = Some("11".into());
    let mut b = make_card("11", "B", &[], "");
    b.superseded_by = Some("10".into());
    let (_, cold_errs) = CardGraph::from_cards(vec![a, b]);
    assert!(cold_errs.iter().any(|e| e.code == "E_SUPERSEDE_CYCLE"));
}

#[test]
fn test_strict_o1_complexity_gate_100_vs_100k() {
    let build_set = |n: usize| -> HashSet<String> {
        let mut s = HashSet::with_capacity(n + 16);
        for i in 1..=n {
            s.insert(i.to_string());
        }
        s.insert("32a".into());
        s.insert("32F".into());
        s.insert("32FA".into());
        s.insert("32Fa".into());
        s
    };

    let set_100 = CountingLookup::new(build_set(100));
    let set_100k = CountingLookup::new(build_set(100_000));

    let res_100 = neighbors(&set_100, "32F").unwrap();
    let count_100 = set_100.count();

    let res_100k = neighbors(&set_100k, "32F").unwrap();
    let count_100k = set_100k.count();

    assert_eq!(res_100, res_100k);
    assert!(count_100 <= 110, "lookup count {count_100} exceeded 110");
    assert_eq!(count_100, count_100k, "lookup count must be strictly O(1) independent of N");

    // Incremental check_graph O(1) gate with CountingLookup
    let probe = make_card("200001", "Probe", &["1", "32F"], "mentions [[32]]");
    set_100.reset();
    set_100k.reset();
    let g100 = CardGraph::new();
    let g100k = CardGraph::new();
    let _ = g100.check_insert_with_lookup(&set_100, &probe);
    let _ = g100k.check_insert_with_lookup(&set_100k, &probe);
    assert!(set_100.count() <= 10);
    assert_eq!(set_100.count(), set_100k.count());
}
