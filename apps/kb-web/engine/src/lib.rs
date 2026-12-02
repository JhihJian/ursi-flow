pub mod config;
pub mod error;
pub mod git;
pub mod location;
pub mod plugin;
pub mod search;
pub mod types;

use std::any::Any;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use chrono::Utc;
use kb_core::{
    allocate_id, card_file_name, compare_ids, extract_mentions, format_card, neighbors, parse_card,
    parse_id, validate_file_name, Card, CardGraph, GraphMutation, IdLookup, ImplicitRelation,
};

pub use config::{lint_card, render_agents_md, KbConfig};
pub use error::{EngineError, Issue, IssueCounts, IssueLevel};
pub use location::{
    idempotency_dir, is_kernel_reserved_file, kb_web_config_path, load_persisted_location_uri,
    parse_file_uri, path_to_file_uri, save_persisted_location_uri, ursi_home_dir,
};
pub use plugin::{
    CommitIntercept, KbPlugin, PluginCommitContext, PluginIndexContext, PluginOpContext,
    PluginValidateContext,
};
pub use search::{
    strip_svg_blocks_for_count, strip_svg_tags_keep_text, Bm25SearchProvider, SearchDocument,
    SearchMatch, SearchProvider,
};
pub use types::{
    CardDetail, CardLinksView, CardListSnapshot, CardRef, CardSummary, CheckResult, CommitInput,
    CommitOp, CommitResult, NewCardDraft, RepoStatus, SearchHit, SearchResult,
};

pub struct KbEngineOptions {
    pub location_uri: String,
    pub search_provider: Option<Arc<dyn SearchProvider>>,
    pub plugins: Vec<Arc<dyn KbPlugin>>,
}

impl KbEngineOptions {
    pub fn new(location_uri: impl Into<String>) -> Self {
        Self {
            location_uri: location_uri.into(),
            search_provider: None,
            plugins: Vec::new(),
        }
    }
}

struct CachedPluginIndices {
    head_sha: String,
    indices: HashMap<String, Arc<dyn Any + Send + Sync>>,
}

struct RepoSnapshot {
    initialized: bool,
    head_sha: Option<String>,
    config: KbConfig,
    graph: CardGraph,
    raw_by_id: HashMap<String, String>,
    file_by_id: HashMap<String, String>,
    non_card_files: BTreeMap<String, String>,
    lower_names: HashMap<String, String>,
    used_ids: HashSet<String>,
    baseline_issues: Vec<Issue>,
}

pub struct KbEngine {
    location_uri: String,
    repo_dir: PathBuf,
    search_provider: Arc<dyn SearchProvider>,
    plugins: Vec<Arc<dyn KbPlugin>>,
    plugin_by_name: HashMap<String, usize>,
    op_to_plugin: HashMap<String, usize>,
    plugin_cache: Mutex<Option<CachedPluginIndices>>,
}

pub fn create_kb_engine(options: KbEngineOptions) -> Result<KbEngine, EngineError> {
    KbEngine::new(options)
}

impl KbEngine {
    pub fn new(options: KbEngineOptions) -> Result<Self, EngineError> {
        let repo_dir = parse_file_uri(&options.location_uri)?;
        let search_provider = options
            .search_provider
            .unwrap_or_else(|| Arc::new(Bm25SearchProvider::new()));

        let mut plugin_by_name = HashMap::new();
        let mut op_to_plugin = HashMap::new();

        for (idx, plugin) in options.plugins.iter().enumerate() {
            let name = plugin.name().to_string();
            if name.trim().is_empty() {
                return Err(EngineError::new(
                    "E_INVALID_PLUGIN",
                    "插件名称不能为空",
                ));
            }
            if plugin_by_name.contains_key(&name) {
                return Err(EngineError::new(
                    "E_INVALID_PLUGIN",
                    format!("重复挂载同名插件: {name}"),
                ));
            }
            for reserved in ["kb.config.json", "AGENTS.md", "README.md", ".git", "1-test.md", "32A-x.md"] {
                if plugin.owns_file(reserved) {
                    return Err(EngineError::new(
                        "E_PLUGIN_NAMESPACE_VIOLATION",
                        format!("插件 {name} 禁止认领内核保留文件: {reserved}"),
                    ));
                }
            }
            for &op in plugin.supported_ops() {
                if matches!(op, "create_card" | "supersede" | "delete_card") {
                    return Err(EngineError::new(
                        "E_PLUGIN_NAMESPACE_VIOLATION",
                        format!("插件 {name} 禁止覆盖内核操作: {op}"),
                    ));
                }
                if op_to_plugin.contains_key(op) {
                    return Err(EngineError::new(
                        "E_INVALID_PLUGIN",
                        format!("插件操作名冲突: {op}"),
                    ));
                }
                op_to_plugin.insert(op.to_string(), idx);
            }
            plugin_by_name.insert(name, idx);
        }

        Ok(Self {
            location_uri: options.location_uri,
            repo_dir,
            search_provider,
            plugins: options.plugins,
            plugin_by_name,
            op_to_plugin,
            plugin_cache: Mutex::new(None),
        })
    }

    pub fn location_uri(&self) -> &str {
        &self.location_uri
    }

    pub fn repo_dir(&self) -> &Path {
        &self.repo_dir
    }

    pub fn status(&self) -> RepoStatus {
        let head_sha = git::head_sha(&self.repo_dir);
        let initialized = self.repo_dir.join(".git").is_dir() && head_sha.is_some();
        RepoStatus {
            location_uri: self.location_uri.clone(),
            initialized,
            head_sha,
        }
    }

    pub fn init_repo(&self) -> Result<RepoStatus, EngineError> {
        let config = if self.repo_dir.join("kb.config.json").exists() {
            let txt = fs::read_to_string(self.repo_dir.join("kb.config.json")).map_err(|e| {
                EngineError::new("E_INTERNAL", format!("读取 kb.config.json 失败: {e}"))
            })?;
            serde_json::from_str::<KbConfig>(&txt).unwrap_or_default()
        } else {
            KbConfig::default()
        };
        let cfg_json = serde_json::to_string_pretty(&config)
            .map_err(|e| EngineError::new("E_INTERNAL", format!("序列化配置失败: {e}")))?;
        let agents_md = self.build_agents_md(&config);
        let sha = git::init_git_repo(&self.repo_dir, &cfg_json, &agents_md)?;
        *self.plugin_cache.lock().unwrap() = None;
        Ok(RepoStatus {
            location_uri: self.location_uri.clone(),
            initialized: true,
            head_sha: Some(sha),
        })
    }

    /// Re-renders `AGENTS.md` from `kb.config.json` and mounted plugin guide sections.
    pub fn sync_agents_md(&self) -> Result<(), EngineError> {
        let config = self.load_config_only();
        let agents_md = self.build_agents_md(&config);
        let path = location::resolve_safe_repo_file(&self.repo_dir, "AGENTS.md")?;
        fs::write(path, agents_md)
            .map_err(|e| EngineError::new("E_INTERNAL", format!("写入 AGENTS.md 失败: {e}")))?;
        Ok(())
    }

    pub fn plugin<T: 'static>(&self, name: &str) -> Option<&T> {
        let &idx = self.plugin_by_name.get(name)?;
        self.plugins[idx].as_any().downcast_ref::<T>()
    }

    /// 1. `list_cards`
    pub fn list_cards(&self) -> Result<CardListSnapshot, EngineError> {
        let snap = self.load_snapshot()?;
        let plugin_indices = self.get_or_build_plugin_indices(&snap)?;
        let all_issues = self.collect_all_issues(&snap, &plugin_indices);
        let issue_counts = IssueCounts::from_issues(&all_issues);

        let mut cards: Vec<CardSummary> = snap
            .graph
            .cards()
            .values()
            .map(|c| {
                let parsed = parse_id(&c.id);
                CardSummary {
                    id: c.id.clone(),
                    root: parsed.as_ref().map_or(0, |p| p.root),
                    stem: parsed.as_ref().map_or_else(|| c.id.clone(), |p| p.stem.clone()),
                    title: c.title.clone(),
                    cues: c.cues.clone(),
                    refs: c.refs.clone(),
                    created: c.created.clone(),
                    superseded_by: c.superseded_by.clone(),
                }
            })
            .collect();
        cards.sort_by(|a, b| compare_ids(&a.id, &b.id));

        Ok(CardListSnapshot {
            location_uri: self.location_uri.clone(),
            initialized: snap.initialized,
            head_sha: snap.head_sha,
            cards,
            issue_counts,
        })
    }

    /// 2. `get_card`
    pub fn get_card(&self, id: &str) -> Result<CardDetail, EngineError> {
        let snap = self.load_snapshot()?;
        let canonical_id = snap.graph.resolve_id(id).ok_or_else(|| {
            EngineError::new("E_CARD_NOT_FOUND", format!("卡片不存在: {id}"))
        })?;
        let card = snap.graph.get(&canonical_id).unwrap().clone();
        let raw = snap
            .raw_by_id
            .get(&canonical_id)
            .cloned()
            .unwrap_or_else(|| format_card(&card));
        let plugin_indices = self.get_or_build_plugin_indices(&snap)?;

        let existing = snap.graph.existing_id_set();
        let n = neighbors(&existing, &canonical_id)?;
        let congeners = n
            .congeners
            .iter()
            .filter_map(|cid| to_card_ref(&snap.graph, cid))
            .collect();
        let adjacents = n
            .adjacents
            .iter()
            .filter_map(|aid| to_card_ref(&snap.graph, aid))
            .collect();
        let links = build_links_view(&snap.graph, &canonical_id);

        let mut issues: Vec<Issue> = snap
            .baseline_issues
            .iter()
            .filter(|i| i.target.as_deref() == Some(&canonical_id))
            .cloned()
            .collect();
        issues.extend(lint_card(&card, &snap.graph, &snap.config));

        let mut facets = BTreeMap::new();
        for plugin in &self.plugins {
            if let Some(pidx) = plugin_indices.get(plugin.name()) {
                if let Some(val) = plugin.card_facet(pidx.as_ref(), &canonical_id) {
                    facets.insert(plugin.name().to_string(), val);
                }
            }
        }

        Ok(CardDetail {
            head_sha: snap.head_sha,
            card,
            raw,
            congeners,
            adjacents,
            links,
            issues,
            facets,
        })
    }

    /// 3. `search`
    pub fn search(&self, query: &str, limit: usize) -> Result<SearchResult, EngineError> {
        let snap = self.load_snapshot()?;
        let plugin_indices = self.get_or_build_plugin_indices(&snap)?;
        let effective_limit = limit.clamp(1, 50);

        if query.trim().is_empty() || snap.graph.is_empty() {
            return Ok(SearchResult {
                head_sha: snap.head_sha,
                query: query.to_string(),
                hits: Vec::new(),
            });
        }

        let mut docs = Vec::with_capacity(snap.graph.len());
        let mut sorted_cards: Vec<&Card> = snap.graph.cards().values().collect();
        sorted_cards.sort_by(|a, b| compare_ids(&a.id, &b.id));

        for card in &sorted_cards {
            let mut extra_parts = Vec::new();
            for plugin in &self.plugins {
                if let Some(pidx) = plugin_indices.get(plugin.name()) {
                    if let Some(text) = plugin.search_text(pidx.as_ref(), &card.id) {
                        if !text.trim().is_empty() {
                            extra_parts.push(text);
                        }
                    }
                }
            }
            docs.push(SearchDocument {
                card,
                extra_text: extra_parts.join("\n"),
            });
        }

        let matches = self.search_provider.search(
            snap.head_sha.as_deref(),
            &docs,
            query,
            effective_limit,
        );

        let existing = snap.graph.existing_id_set();
        let mut hits = Vec::with_capacity(matches.len());
        for m in matches {
            let Some(card) = snap.graph.get(&m.id) else {
                continue;
            };
            let n = neighbors(&existing, &card.id)?;
            let congeners = n
                .congeners
                .iter()
                .filter_map(|cid| to_card_ref(&snap.graph, cid))
                .collect();
            let adjacents = n
                .adjacents
                .iter()
                .filter_map(|aid| to_card_ref(&snap.graph, aid))
                .collect();
            let links = build_links_view(&snap.graph, &card.id);
            let mut facets = BTreeMap::new();
            for plugin in &self.plugins {
                if let Some(pidx) = plugin_indices.get(plugin.name()) {
                    if let Some(val) = plugin.card_facet(pidx.as_ref(), &card.id) {
                        facets.insert(plugin.name().to_string(), val);
                    }
                }
            }
            hits.push(SearchHit {
                card: card.clone(),
                score: m.score,
                snippet: m.snippet,
                congeners,
                adjacents,
                links,
                facets,
            });
        }

        Ok(SearchResult {
            head_sha: snap.head_sha,
            query: query.to_string(),
            hits,
        })
    }

    /// 4. `check`
    pub fn check(&self) -> Result<CheckResult, EngineError> {
        let snap = self.load_snapshot()?;
        let plugin_indices = self.get_or_build_plugin_indices(&snap)?;
        let issues = self.collect_all_issues(&snap, &plugin_indices);
        Ok(CheckResult {
            head_sha: snap.head_sha,
            issues,
        })
    }

    /// 5. `commit`
    pub fn commit(&self, tx: CommitInput, dry_run: bool) -> Result<CommitResult, EngineError> {
        if tx.author.trim().is_empty() {
            return Err(EngineError::new("E_INVALID_ARGUMENT", "author 不能为空"));
        }
        if tx.rationale.trim().is_empty() {
            return Err(EngineError::new("E_INVALID_ARGUMENT", "rationale 不能为空"));
        }

        // For real commits, require initialized repo and acquire cross-process lock.
        let _lock_guard = if !dry_run {
            if !self.repo_dir.join(".git").is_dir() {
                return Err(EngineError::new(
                    "E_NOT_INITIALIZED",
                    format!("仓库尚未初始化: {}", self.location_uri),
                ));
            }
            let guard = git::acquire_repo_lock(&self.repo_dir)?;
            if let Some(key) = &tx.idempotency_key {
                if let Some(cached) = self.load_idempotency_receipt(key) {
                    return Ok(cached);
                }
            }
            Some(guard)
        } else {
            if let Some(key) = &tx.idempotency_key {
                if let Some(cached) = self.load_idempotency_receipt(key) {
                    return Ok(cached);
                }
            }
            None
        };

        let snap = self.load_snapshot()?;
        if !dry_run && !snap.initialized {
            return Err(EngineError::new(
                "E_NOT_INITIALIZED",
                format!("仓库尚未完成初始化提交: {}", self.location_uri),
            ));
        }

        // Build plugin indices for delete_guard / validation.
        let plugin_indices = self.get_or_build_plugin_indices(&snap)?;

        // Optimistic concurrency check & conflict detection against base_sha..HEAD.
        let mut rebased_changed_files: Option<HashSet<String>> = None;
        if let Some(base) = &tx.base_sha {
            let Some(cur_head) = &snap.head_sha else {
                return Err(EngineError::new(
                    "E_STALE_BASE",
                    "当前仓库尚无提交基线，与指定的 baseSha 不匹配",
                ));
            };
            if base != cur_head {
                if !git::commit_exists(&self.repo_dir, base) {
                    return Err(EngineError::new(
                        "E_STALE_BASE",
                        format!("无效或未知的 baseSha: {base}"),
                    ));
                }
                let changed = git::changed_files_between(&self.repo_dir, base, cur_head)?;
                // Check direct file intersection for supersede / delete_card / relation.target.
                for op in &tx.ops {
                    match op {
                        CommitOp::Supersede { id, .. } | CommitOp::DeleteCard { id } => {
                            if !id.starts_with('$') {
                                if let Some(fname) = snap.file_by_id.get(id) {
                                    if changed.contains(fname) {
                                        return Err(EngineError::new(
                                            "E_STALE_BASE",
                                            format!("卡片 {id} ({fname}) 在并发提交中已被修改，请基于最新基线重试"),
                                        ));
                                    }
                                } else if changed_touches_card_id(&changed, id) {
                                    return Err(EngineError::new(
                                        "E_STALE_BASE",
                                        format!("卡片 {id} 在并发提交中已被修改或删除，请基于最新基线重试"),
                                    ));
                                }
                            }
                        }
                        CommitOp::CreateCard { relation, .. } => {
                            if let Some(rel) = relation {
                                let target = match rel {
                                    ImplicitRelation::Congener { target } => target,
                                    ImplicitRelation::Adjacent { target } => target,
                                };
                                if !target.starts_with('$') && changed_touches_card_id(&changed, target) {
                                    // If target itself was deleted or changed, fail stale base.
                                    if snap.graph.get(target).is_none() {
                                        return Err(EngineError::new(
                                            "E_STALE_BASE",
                                            format!("关系目标卡片 {target} 在并发提交中已被删除"),
                                        ));
                                    }
                                }
                            }
                        }
                        CommitOp::Plugin { .. } => {}
                    }
                }
                rebased_changed_files = Some(changed);
            }
        }

        // Simulation sandbox
        let mut sim_graph = snap.graph.clone();
        let mut sim_used_ids = snap.used_ids.clone();
        let mut sim_non_card_files = snap.non_card_files.clone();
        let mut sim_lower_names = snap.lower_names.clone();
        let mut sim_file_by_id = snap.file_by_id.clone();

        let mut assigned_ids_hash: HashMap<String, String> = HashMap::new();
        let mut assigned_ids_btree: BTreeMap<String, String> = BTreeMap::new();
        let mut staged_writes: BTreeMap<String, String> = BTreeMap::new();
        let mut staged_deletes: BTreeSet<String> = BTreeSet::new();
        let mut touched_cards: BTreeSet<String> = BTreeSet::new();
        let mut touched_files: BTreeSet<String> = BTreeSet::new();
        let mut issues: Vec<Issue> = Vec::new();

        // Pass 1: Allocate IDs for all CreateCards in order, record temp_ids.
        let mut created_drafts: Vec<(String, NewCardDraft)> = Vec::new();
        let today = Utc::now().format("%Y-%m-%d").to_string();

        for op in &tx.ops {
            if let CommitOp::CreateCard {
                temp_id,
                relation,
                card,
            } = op
            {
                if card.title.trim().is_empty() {
                    return Err(EngineError::new("E_INVALID_ARGUMENT", "卡片标题不能为空"));
                }
                let resolved_relation = match relation {
                    None => None,
                    Some(ImplicitRelation::Congener { target }) => {
                        let t = resolve_id_token(target, &assigned_ids_hash)?;
                        if !sim_graph.contains_id(&t)
                            && !created_drafts.iter().any(|(id, _)| id == &t)
                        {
                            return Err(EngineError::new(
                                "E_CARD_NOT_FOUND",
                                format!("congener 目标卡片不存在: {t}"),
                            ));
                        }
                        Some(ImplicitRelation::Congener { target: t })
                    }
                    Some(ImplicitRelation::Adjacent { target }) => {
                        let t = resolve_id_token(target, &assigned_ids_hash)?;
                        if !sim_graph.contains_id(&t)
                            && !created_drafts.iter().any(|(id, _)| id == &t)
                        {
                            return Err(EngineError::new(
                                "E_CARD_NOT_FOUND",
                                format!("adjacent 目标卡片不存在: {t}"),
                            ));
                        }
                        Some(ImplicitRelation::Adjacent { target: t })
                    }
                };

                let new_id = allocate_id(&sim_used_ids, resolved_relation.as_ref())?;
                sim_used_ids.insert(new_id.clone());

                if let Some(tid) = temp_id {
                    if assigned_ids_hash.contains_key(tid) {
                        return Err(EngineError::new(
                            "E_DUPLICATE_TEMP_ID",
                            format!("重复的临时标识: {tid}"),
                        ));
                    }
                    assigned_ids_hash.insert(tid.clone(), new_id.clone());
                    assigned_ids_btree.insert(tid.clone(), new_id.clone());
                }
                created_drafts.push((new_id, card.clone()));
            }
        }

        // Pass 2: Materialize created cards with all $tempIds resolved, check filenames & collisions.
        let mut new_cards: Vec<Card> = Vec::with_capacity(created_drafts.len());
        for (new_id, draft) in created_drafts {
            let resolved_refs: Vec<String> = draft
                .refs
                .iter()
                .map(|r| resolve_id_token(r, &assigned_ids_hash))
                .collect::<Result<Vec<_>, _>>()?;
            let resolved_body = substitute_temp_mentions(&draft.body, &assigned_ids_hash);

            let card = Card {
                id: new_id.clone(),
                title: draft.title.clone(),
                body: resolved_body,
                cues: draft.cues.clone(),
                refs: resolved_refs,
                created: draft
                    .created
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| today.clone()),
                superseded_by: None,
                aliases: draft.aliases.clone(),
            };

            let fname = card_file_name(&card.id, &card.title);
            validate_file_name(&fname)?;
            let lower = fname.to_lowercase();
            if let Some(existing) = sim_lower_names.get(&lower) {
                return Err(EngineError::new(
                    "E_CASE_COLLISION",
                    format!("文件名 {fname} 与已有文件 {existing} 发生大小写冲突"),
                ));
            }
            if let Some(changed) = &rebased_changed_files {
                if changed.contains(&fname) {
                    return Err(EngineError::new(
                        "E_STALE_BASE",
                        format!("目标文件名 {fname} 在并发提交中已被占用"),
                    ));
                }
            }
            sim_lower_names.insert(lower, fname.clone());
            sim_file_by_id.insert(card.id.clone(), fname.clone());
            let formatted = format_card(&card);
            // Verify lossless parse on generated file.
            parse_card(&formatted)?;
            staged_writes.insert(fname.clone(), formatted);
            touched_cards.insert(card.id.clone());
            touched_files.insert(fname);
            new_cards.push(card);
        }

        // Insert new cards into sim_graph (first register nodes so mutual refs in same tx resolve).
        let mut all_sim_cards: Vec<Card> = sim_graph.cards().values().cloned().collect();
        for nc in &new_cards {
            if sim_graph.contains_id(&nc.id) {
                issues.push(Issue {
                    level: IssueLevel::Error,
                    code: "E_DUPLICATE_ID".to_string(),
                    target: Some(nc.id.clone()),
                    message: format!("知识卡编号 {} 已存在", nc.id),
                    hint: None,
                });
            }
            all_sim_cards.push(nc.clone());
        }
        let (rebuilt_sim, _) = CardGraph::from_cards(all_sim_cards);
        // Check refs & mentions of every newly created card against `rebuilt_sim`.
        for nc in &new_cards {
            for r in &nc.refs {
                if r == &nc.id {
                    issues.push(Issue {
                        level: IssueLevel::Error,
                        code: "E_SELF_REF".to_string(),
                        target: Some(nc.id.clone()),
                        message: format!("卡片 {} 的 refs 不能引用自身", nc.id),
                        hint: Some("移除自引用编号".to_string()),
                    });
                } else if !rebuilt_sim.contains_id(r) {
                    issues.push(Issue {
                        level: IssueLevel::Error,
                        code: "E_BROKEN_REF".to_string(),
                        target: Some(nc.id.clone()),
                        message: format!("卡片 {} 的 refs 引用了不存在的卡片 {r}", nc.id),
                        hint: Some("确认目标卡片编号存在或在同事务中创建".to_string()),
                    });
                }
            }
            for m in extract_mentions(&nc.body) {
                if m == nc.id {
                    issues.push(Issue {
                        level: IssueLevel::Error,
                        code: "E_SELF_REF".to_string(),
                        target: Some(nc.id.clone()),
                        message: format!("卡片 {} 正文中的 [[{m}]] 不能引用自身", nc.id),
                        hint: None,
                    });
                } else if !rebuilt_sim.contains_id(&m) {
                    issues.push(Issue {
                        level: IssueLevel::Error,
                        code: "E_BROKEN_REF".to_string(),
                        target: Some(nc.id.clone()),
                        message: format!("卡片 {} 正文中的 [[{m}]] 引用了不存在的卡片", nc.id),
                        hint: Some("确认内联引用目标存在".to_string()),
                    });
                }
            }
        }
        sim_graph = rebuilt_sim;

        // Pass 3: Execute Supersede, DeleteCard, and Plugin ops in sequence.
        let mut raw_ops_resolved: Vec<serde_json::Value> = Vec::with_capacity(tx.ops.len());
        for op in &tx.ops {
            match op {
                CommitOp::CreateCard { .. } => {
                    if let Ok(v) = serde_json::to_value(op) {
                        raw_ops_resolved.push(substitute_json_temp_ids(&v, &assigned_ids_hash));
                    }
                }
                CommitOp::Supersede { id, by } => {
                    let target_id = resolve_id_token(id, &assigned_ids_hash)?;
                    let by_id = resolve_id_token(by, &assigned_ids_hash)?;
                    let g_errs = sim_graph.check_graph(&GraphMutation::Supersede {
                        id: &target_id,
                        by: &by_id,
                    });
                    if !g_errs.is_empty() {
                        for ge in g_errs {
                            issues.push(Issue {
                                level: IssueLevel::Error,
                                code: ge.code.to_string(),
                                target: Some(ge.target),
                                message: ge.message,
                                hint: Some("检查取代目标是否存在、未被取代且不构成环路".to_string()),
                            });
                        }
                    } else {
                        let _ = sim_graph.supersede_card(&target_id, &by_id);
                        if let Some(updated_card) = sim_graph.get(&target_id) {
                            let fname = sim_file_by_id.get(&target_id).cloned().unwrap_or_else(|| {
                                card_file_name(&updated_card.id, &updated_card.title)
                            });
                            staged_writes.insert(fname.clone(), format_card(updated_card));
                            touched_cards.insert(target_id.clone());
                            touched_files.insert(fname);
                        }
                    }
                    raw_ops_resolved.push(serde_json::json!({
                        "op": "supersede",
                        "id": target_id,
                        "by": by_id,
                    }));
                }
                CommitOp::DeleteCard { id } => {
                    let target_id = resolve_id_token(id, &assigned_ids_hash)?;
                    if !sim_graph.contains_id(&target_id) {
                        issues.push(Issue {
                            level: IssueLevel::Error,
                            code: "E_CARD_NOT_FOUND".to_string(),
                            target: Some(target_id.clone()),
                            message: format!("待删除卡片 {target_id} 不存在"),
                            hint: None,
                        });
                    } else {
                        if let Some(links) = sim_graph.links(&target_id) {
                            if !links.cited_by.is_empty() {
                                issues.push(Issue {
                                    level: IssueLevel::Error,
                                    code: "E_DELETE_CITED".to_string(),
                                    target: Some(target_id.clone()),
                                    message: format!(
                                        "卡片 {target_id} 仍被 {} 引用，禁止删除",
                                        links.cited_by.join(", ")
                                    ),
                                    hint: Some("请改用 supersede 标记取代，或先解除下游引用".to_string()),
                                });
                            }
                            if !links.supersedes.is_empty() {
                                issues.push(Issue {
                                    level: IssueLevel::Error,
                                    code: "E_DELETE_CITED".to_string(),
                                    target: Some(target_id.clone()),
                                    message: format!(
                                        "卡片 {target_id} 被旧卡 {} 的 supersededBy 指向，禁止删除",
                                        links.supersedes.join(", ")
                                    ),
                                    hint: None,
                                });
                            }
                        }
                        if let Some(p) = parse_id(&target_id) {
                            if p.cong.is_none() {
                                let children: Vec<String> = sim_graph
                                    .cards()
                                    .keys()
                                    .filter(|k| *k != &target_id)
                                    .filter(|k| {
                                        parse_id(k).map_or(false, |op| {
                                            op.stem == p.stem
                                                || (op.stem.starts_with(&p.stem)
                                                    && op.stem.len() > p.stem.len())
                                        })
                                    })
                                    .cloned()
                                    .collect();
                                if !children.is_empty() {
                                    issues.push(Issue {
                                        level: IssueLevel::Error,
                                        code: "E_DELETE_HAS_CHILDREN".to_string(),
                                        target: Some(target_id.clone()),
                                        message: format!(
                                            "卡片 {target_id} 存在前缀子后缀卡 ({})，禁止删除",
                                            children.join(", ")
                                        ),
                                        hint: Some("需先删除子后缀卡或改用 supersede".to_string()),
                                    });
                                }
                            }
                        }
                        for plugin in &self.plugins {
                            if let Some(pidx) = plugin_indices.get(plugin.name()) {
                                let blockers = plugin.delete_guard(pidx.as_ref(), &target_id);
                                if !blockers.is_empty() {
                                    issues.push(Issue {
                                        level: IssueLevel::Error,
                                        code: "E_DELETE_BLOCKED_BY_PLUGIN".to_string(),
                                        target: Some(target_id.clone()),
                                        message: format!(
                                            "插件 {} 阻止删除卡片 {target_id}（引用方: {}）",
                                            plugin.name(),
                                            blockers.join(", ")
                                        ),
                                        hint: Some("请先从插件关联结构中移除该卡片".to_string()),
                                    });
                                }
                            }
                        }
                        sim_graph.remove_card(&target_id);
                        if let Some(fname) = sim_file_by_id.remove(&target_id) {
                            sim_lower_names.remove(&fname.to_lowercase());
                            staged_writes.remove(&fname);
                            staged_deletes.insert(fname.clone());
                            touched_files.insert(fname);
                        }
                        touched_cards.insert(target_id.clone());
                    }
                    raw_ops_resolved.push(serde_json::json!({
                        "op": "delete_card",
                        "id": target_id,
                    }));
                }
                CommitOp::Plugin { op: op_name, payload } => {
                    let Some(&p_idx) = self.op_to_plugin.get(op_name) else {
                        return Err(EngineError::new(
                            "E_UNKNOWN_OP",
                            format!("未知的事务操作: {op_name}"),
                        ));
                    };
                    let plugin = &self.plugins[p_idx];
                    let resolved_payload = substitute_json_temp_ids(payload, &assigned_ids_hash);
                    let mut plugin_touched = BTreeSet::new();
                    {
                        let mut ctx = PluginOpContext::new(
                            plugin.name(),
                            plugin.as_ref(),
                            &sim_graph,
                            &assigned_ids_hash,
                            &mut sim_non_card_files,
                            &mut sim_lower_names,
                            &mut staged_writes,
                            &mut staged_deletes,
                            &mut plugin_touched,
                        );
                        plugin.apply_op(&mut ctx, op_name, &resolved_payload)?;
                    }
                    if let Some(changed) = &rebased_changed_files {
                        for f in &plugin_touched {
                            if changed.contains(f) {
                                return Err(EngineError::new(
                                    "E_STALE_BASE",
                                    format!("插件文件 {f} 在并发提交中已被修改"),
                                ));
                            }
                        }
                    }
                    touched_files.extend(plugin_touched);
                    raw_ops_resolved.push(resolved_payload);
                }
            }
        }

        // Pass 4: Lint newly created cards & run plugin validation hooks.
        for nc in &new_cards {
            issues.extend(lint_card(nc, &sim_graph, &snap.config));
        }
        let validate_ctx = PluginValidateContext {
            graph: &sim_graph,
            files: &sim_non_card_files,
            touched_cards: &touched_cards,
            touched_files: &touched_files,
        };
        for plugin in &self.plugins {
            issues.extend(plugin.validate(&validate_ctx));
        }

        // Check if any error blocks commit:
        // Any error produced during ops or targeting touched cards/files blocks!
        let has_blocking_error = issues.iter().any(|i| i.level == IssueLevel::Error);
        if has_blocking_error {
            return Err(EngineError::validation_failed(issues));
        }

        if dry_run {
            return Ok(CommitResult {
                status: "dry_run".to_string(),
                dry_run: true,
                head_sha: snap.head_sha,
                assigned_ids: assigned_ids_btree,
                issues,
                details: None,
            });
        }

        // Pass 5: Plugin `before_commit` interceptors.
        let commit_ctx = PluginCommitContext {
            author: &tx.author,
            rationale: &tx.rationale,
            base_sha: tx.base_sha.as_deref(),
            graph: &sim_graph,
            assigned_ids: &assigned_ids_btree,
            touched_cards: &touched_cards,
            staged_writes: &staged_writes,
            staged_deletes: &staged_deletes,
            raw_ops: &raw_ops_resolved,
        };
        for plugin in &self.plugins {
            if let Some(intercept) = plugin.before_commit(&commit_ctx)? {
                let res = CommitResult {
                    status: intercept.status,
                    dry_run: false,
                    head_sha: snap.head_sha,
                    assigned_ids: assigned_ids_btree,
                    issues,
                    details: intercept.details,
                };
                if let Some(key) = &tx.idempotency_key {
                    self.save_idempotency_receipt(key, &res);
                }
                return Ok(res);
            }
        }

        // Pass 6: Atomic write & Git commit.
        let changeset_id = format!(
            "cs-{}-{}",
            Utc::now().format("%Y%m%d%H%M%S"),
            std::process::id()
        );
        let new_sha = git::apply_and_commit_changes(
            &self.repo_dir,
            &staged_writes,
            &staged_deletes,
            &tx.author,
            &tx.rationale,
            &changeset_id,
        )?;
        *self.plugin_cache.lock().unwrap() = None;

        let res = CommitResult {
            status: "committed".to_string(),
            dry_run: false,
            head_sha: Some(new_sha),
            assigned_ids: assigned_ids_btree,
            issues,
            details: None,
        };
        if let Some(key) = &tx.idempotency_key {
            self.save_idempotency_receipt(key, &res);
        }
        Ok(res)
    }

    fn build_agents_md(&self, config: &KbConfig) -> String {
        let plugin_sections: Vec<(String, String)> = self
            .plugins
            .iter()
            .filter_map(|p| {
                p.guide_section()
                    .map(|sec| (p.name().to_string(), sec))
            })
            .collect();
        render_agents_md(config, &plugin_sections)
    }

    fn load_config_only(&self) -> KbConfig {
        let path = self.repo_dir.join("kb.config.json");
        if let Ok(txt) = fs::read_to_string(path) {
            if let Ok(cfg) = serde_json::from_str::<KbConfig>(&txt) {
                return cfg;
            }
        }
        KbConfig::default()
    }

    fn load_snapshot(&self) -> Result<RepoSnapshot, EngineError> {
        let head_sha = git::head_sha(&self.repo_dir);
        let initialized = self.repo_dir.join(".git").is_dir() && head_sha.is_some();
        let mut baseline_issues = Vec::new();

        if !self.repo_dir.exists() {
            return Ok(RepoSnapshot {
                initialized: false,
                head_sha: None,
                config: KbConfig::default(),
                graph: CardGraph::new(),
                raw_by_id: HashMap::new(),
                file_by_id: HashMap::new(),
                non_card_files: BTreeMap::new(),
                lower_names: HashMap::new(),
                used_ids: HashSet::new(),
                baseline_issues,
            });
        }

        let canon_repo = fs::canonicalize(&self.repo_dir).map_err(|e| {
            EngineError::new(
                "E_INVALID_LOCATION",
                format!("无法读取知识库目录 {}: {e}", self.repo_dir.display()),
            )
        })?;

        let mut config = KbConfig::default();
        let cfg_path = self.repo_dir.join("kb.config.json");
        if cfg_path.exists() {
            match fs::read_to_string(&cfg_path) {
                Ok(txt) => match serde_json::from_str::<KbConfig>(&txt) {
                    Ok(parsed) => config = parsed,
                    Err(e) => baseline_issues.push(Issue {
                        level: IssueLevel::Error,
                        code: "E_INVALID_CONFIG".to_string(),
                        target: Some("kb.config.json".to_string()),
                        message: format!("解析 kb.config.json 失败: {e}"),
                        hint: Some("检查 kb.config.json 格式并修复".to_string()),
                    }),
                },
                Err(e) => baseline_issues.push(Issue {
                    level: IssueLevel::Error,
                    code: "E_INVALID_CONFIG".to_string(),
                    target: Some("kb.config.json".to_string()),
                    message: format!("读取 kb.config.json 失败: {e}"),
                    hint: None,
                }),
            }
        }

        let mut entries: Vec<String> = Vec::new();
        let read_dir = fs::read_dir(&self.repo_dir).map_err(|e| {
            EngineError::new(
                "E_INTERNAL",
                format!("读取目录失败 {}: {e}", self.repo_dir.display()),
            )
        })?;
        for entry in read_dir {
            let entry = entry.map_err(|e| EngineError::new("E_INTERNAL", format!("{e}")))?;
            let fname = entry.file_name().to_string_lossy().to_string();
            if fname.starts_with('.') {
                continue;
            }
            let file_type = entry
                .file_type()
                .map_err(|e| EngineError::new("E_INTERNAL", format!("{e}")))?;
            if file_type.is_dir() {
                continue;
            }
            entries.push(fname);
        }
        entries.sort();

        let mut lower_names: HashMap<String, String> = HashMap::new();
        let mut cards = Vec::new();
        let mut raw_by_id = HashMap::new();
        let mut file_by_id = HashMap::new();
        let mut non_card_files = BTreeMap::new();

        for fname in entries {
            let lower = fname.to_lowercase();
            if let Some(prev) = lower_names.get(&lower) {
                baseline_issues.push(Issue {
                    level: IssueLevel::Error,
                    code: "E_CASE_COLLISION".to_string(),
                    target: Some(fname.clone()),
                    message: format!("文件名大小写冲突: {fname} 与 {prev}"),
                    hint: Some("重命名或移除冲突文件以兼容大小写不敏感文件系统".to_string()),
                });
            } else {
                lower_names.insert(lower, fname.clone());
            }

            let safe_path = match location::resolve_safe_repo_file(&canon_repo, &fname) {
                Ok(p) => p,
                Err(e) => {
                    baseline_issues.push(Issue {
                        level: IssueLevel::Error,
                        code: e.code,
                        target: Some(fname.clone()),
                        message: e.message,
                        hint: None,
                    });
                    continue;
                }
            };

            if matches!(
                fname.to_lowercase().as_str(),
                "kb.config.json" | "agents.md" | "readme.md"
            ) {
                continue;
            }

            if let Some(file_id) = location::extract_card_id_from_filename(&fname) {
                let raw = match fs::read_to_string(&safe_path) {
                    Ok(s) => s,
                    Err(e) => {
                        baseline_issues.push(Issue {
                            level: IssueLevel::Error,
                            code: "E_READ_CARD".to_string(),
                            target: Some(fname.clone()),
                            message: format!("读取卡片文件 {fname} 失败: {e}"),
                            hint: None,
                        });
                        continue;
                    }
                };
                match parse_card(&raw) {
                    Ok(card) => {
                        if card.id != file_id {
                            baseline_issues.push(Issue {
                                level: IssueLevel::Error,
                                code: "E_FILENAME_ID_MISMATCH".to_string(),
                                target: Some(card.id.clone()),
                                message: format!(
                                    "文件名编号 {file_id} 与卡片元信息 id {} 不一致 ({fname})",
                                    card.id
                                ),
                                hint: Some("确保文件名与 Frontmatter id 一致".to_string()),
                            });
                        }
                        raw_by_id.insert(card.id.clone(), raw);
                        file_by_id.insert(card.id.clone(), fname);
                        cards.push(card);
                    }
                    Err(e) => {
                        baseline_issues.push(Issue {
                            level: IssueLevel::Error,
                            code: e.code.to_string(),
                            target: Some(fname),
                            message: e.message,
                            hint: Some("修复该卡片的 Frontmatter 元信息".to_string()),
                        });
                    }
                }
            } else if self.plugins.iter().any(|p| p.owns_file(&fname)) {
                if let Ok(content) = fs::read_to_string(&safe_path) {
                    non_card_files.insert(fname, content);
                }
            }
        }

        let (graph, graph_errs) = CardGraph::from_cards(cards);
        for ge in graph_errs {
            baseline_issues.push(Issue {
                level: IssueLevel::Error,
                code: ge.code.to_string(),
                target: Some(ge.target),
                message: ge.message,
                hint: None,
            });
        }

        let mut used_ids = git::list_history_ids(&self.repo_dir)?;
        for (id, card) in graph.cards() {
            used_ids.insert(id.clone());
            for a in &card.aliases {
                used_ids.insert(a.clone());
            }
        }

        Ok(RepoSnapshot {
            initialized,
            head_sha,
            config,
            graph,
            raw_by_id,
            file_by_id,
            non_card_files,
            lower_names,
            used_ids,
            baseline_issues,
        })
    }

    fn get_or_build_plugin_indices(
        &self,
        snap: &RepoSnapshot,
    ) -> Result<HashMap<String, Arc<dyn Any + Send + Sync>>, EngineError> {
        if self.plugins.is_empty() {
            return Ok(HashMap::new());
        }
        if let Some(sha) = &snap.head_sha {
            let guard = self.plugin_cache.lock().unwrap();
            if let Some(cached) = guard.as_ref() {
                if &cached.head_sha == sha {
                    return Ok(cached.indices.clone());
                }
            }
        }

        let ctx = PluginIndexContext {
            head_sha: snap.head_sha.as_deref(),
            graph: &snap.graph,
            files: &snap.non_card_files,
        };
        let mut indices = HashMap::with_capacity(self.plugins.len());
        for plugin in &self.plugins {
            let boxed = plugin.index(&ctx)?;
            let arc: Arc<dyn Any + Send + Sync> = Arc::from(boxed);
            indices.insert(plugin.name().to_string(), arc);
        }

        if let Some(sha) = &snap.head_sha {
            let mut guard = self.plugin_cache.lock().unwrap();
            *guard = Some(CachedPluginIndices {
                head_sha: sha.clone(),
                indices: indices.clone(),
            });
        }

        Ok(indices)
    }

    fn collect_all_issues(
        &self,
        snap: &RepoSnapshot,
        _plugin_indices: &HashMap<String, Arc<dyn Any + Send + Sync>>,
    ) -> Vec<Issue> {
        let mut issues = snap.baseline_issues.clone();
        let mut sorted_cards: Vec<&Card> = snap.graph.cards().values().collect();
        sorted_cards.sort_by(|a, b| compare_ids(&a.id, &b.id));
        for card in sorted_cards {
            issues.extend(lint_card(card, &snap.graph, &snap.config));
        }
        let empty_set = BTreeSet::new();
        let validate_ctx = PluginValidateContext {
            graph: &snap.graph,
            files: &snap.non_card_files,
            touched_cards: &empty_set,
            touched_files: &empty_set,
        };
        for plugin in &self.plugins {
            issues.extend(plugin.validate(&validate_ctx));
        }
        issues
    }

    fn idempotency_path(&self, key: &str) -> PathBuf {
        let canon = fs::canonicalize(&self.repo_dir).unwrap_or_else(|_| self.repo_dir.clone());
        let combined = format!("{}\0{}", canon.display(), key);
        let h1 = fnv1a_64(combined.as_bytes(), 0xcbf29ce484222325);
        let h2 = fnv1a_64(combined.as_bytes(), 0x84222325cbf29ce4);
        idempotency_dir().join(format!("{h1:016x}{h2:016x}.json"))
    }

    fn load_idempotency_receipt(&self, key: &str) -> Option<CommitResult> {
        let path = self.idempotency_path(key);
        let content = fs::read_to_string(path).ok()?;
        serde_json::from_str(&content).ok()
    }

    fn save_idempotency_receipt(&self, key: &str, result: &CommitResult) {
        let dir = idempotency_dir();
        if fs::create_dir_all(&dir).is_err() {
            return;
        }
        let path = self.idempotency_path(key);
        let tmp = dir.join(format!(".tmp-{}.json", std::process::id()));
        if let Ok(json) = serde_json::to_string_pretty(result) {
            if fs::write(&tmp, json).is_ok() {
                let _ = fs::rename(tmp, path);
            }
        }
    }
}

fn fnv1a_64(bytes: &[u8], offset_basis: u64) -> u64 {
    let mut hash = offset_basis;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn resolve_id_token(
    token: &str,
    assigned_ids: &HashMap<String, String>,
) -> Result<String, EngineError> {
    if let Some(real) = assigned_ids.get(token) {
        return Ok(real.clone());
    }
    if token.starts_with('$') {
        return Err(EngineError::new(
            "E_UNRESOLVED_TEMP_ID",
            format!("未解析的临时卡片标识: {token}"),
        ));
    }
    Ok(token.to_string())
}

fn substitute_temp_mentions(body: &str, assigned_ids: &HashMap<String, String>) -> String {
    if assigned_ids.is_empty() || !body.contains("[[$") {
        return body.to_string();
    }
    let mut out = body.to_string();
    for (temp, real) in assigned_ids {
        let needle = format!("[[{temp}]]");
        if out.contains(&needle) {
            out = out.replace(&needle, &format!("[[{real}]]"));
        }
    }
    out
}

fn substitute_json_temp_ids(
    val: &serde_json::Value,
    assigned_ids: &HashMap<String, String>,
) -> serde_json::Value {
    match val {
        serde_json::Value::String(s) => {
            if let Some(real) = assigned_ids.get(s) {
                serde_json::Value::String(real.clone())
            } else {
                serde_json::Value::String(s.clone())
            }
        }
        serde_json::Value::Array(arr) => serde_json::Value::Array(
            arr.iter()
                .map(|v| substitute_json_temp_ids(v, assigned_ids))
                .collect(),
        ),
        serde_json::Value::Object(map) => {
            let mut new_map = serde_json::Map::with_capacity(map.len());
            for (k, v) in map {
                new_map.insert(k.clone(), substitute_json_temp_ids(v, assigned_ids));
            }
            serde_json::Value::Object(new_map)
        }
        other => other.clone(),
    }
}

fn changed_touches_card_id(changed: &HashSet<String>, id: &str) -> bool {
    changed.iter().any(|fname| {
        location::extract_card_id_from_filename(fname).as_deref() == Some(id)
    })
}

fn to_card_ref(graph: &CardGraph, id: &str) -> Option<CardRef> {
    let card = graph.get(id)?;
    Some(CardRef {
        id: card.id.clone(),
        title: card.title.clone(),
        superseded_by: card.superseded_by.clone(),
    })
}

fn build_links_view(graph: &CardGraph, id: &str) -> CardLinksView {
    let Some(links) = graph.links(id) else {
        return CardLinksView {
            refs: Vec::new(),
            mentions: Vec::new(),
            cited_by: Vec::new(),
            superseded_by: None,
            supersedes: Vec::new(),
        };
    };
    CardLinksView {
        refs: links
            .refs
            .iter()
            .filter_map(|r| to_card_ref(graph, r))
            .collect(),
        mentions: links
            .mentions
            .iter()
            .filter_map(|m| to_card_ref(graph, m))
            .collect(),
        cited_by: links
            .cited_by
            .iter()
            .filter_map(|c| to_card_ref(graph, c))
            .collect(),
        superseded_by: links
            .superseded_by
            .as_deref()
            .and_then(|s| to_card_ref(graph, s)),
        supersedes: links
            .supersedes
            .iter()
            .filter_map(|s| to_card_ref(graph, s))
            .collect(),
    }
}
