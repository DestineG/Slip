use chrono::{Duration, Utc};
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use thiserror::Error;
use uuid::Uuid;

pub const SCHEMA_VERSION: u32 = 1;
pub const MAX_OPEN_NOTES: usize = 7;
pub const RECEIPT_RETENTION_DAYS: i64 = 30;
pub const MAX_SNAPSHOTS_PER_NOTE: usize = 120;
pub const MIN_SNAPSHOTS_KEPT: usize = 20;
pub const SNAPSHOT_RETENTION_HOURS: i64 = 48;

#[derive(Debug, Error)]
pub enum SlipError {
    #[error("NOT_FOUND: {0}")]
    NotFound(String),
    #[error("SNAPSHOT_EXPIRED: {0}")]
    SnapshotExpired(String),
    #[error("CONFLICT: expected rev {expected_rev}, current rev {current_rev}")]
    Conflict {
        expected_rev: u64,
        current_rev: u64,
        current_token: String,
    },
    #[error("IDEMPOTENCY_MISMATCH: request_id {0} was already used with a different payload")]
    IdempotencyMismatch(String),
    #[error("INVALID_DOCUMENT: {0}")]
    InvalidDocument(String),
    #[error("LIMIT_EXCEEDED: {0}")]
    LimitExceeded(String),
    #[error("IO_ERROR: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON_ERROR: {0}")]
    Json(#[from] serde_json::Error),
}

impl SlipError {
    pub fn code(&self) -> &'static str {
        match self {
            SlipError::NotFound(_) => "NOT_FOUND",
            SlipError::SnapshotExpired(_) => "SNAPSHOT_EXPIRED",
            SlipError::Conflict { .. } => "CONFLICT",
            SlipError::IdempotencyMismatch(_) => "IDEMPOTENCY_MISMATCH",
            SlipError::InvalidDocument(_) => "INVALID_DOCUMENT",
            SlipError::LimitExceeded(_) => "LIMIT_EXCEEDED",
            SlipError::Io(_) => "IO_ERROR",
            SlipError::Json(_) => "INVALID_DOCUMENT",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BlockType {
    Text,
    Heading,
    Check,
    Divider,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Block {
    pub id: String,
    #[serde(rename = "type")]
    pub block_type: BlockType,
    #[serde(default)]
    pub indent: u8,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub checked: bool,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockInput {
    pub id: Option<String>,
    #[serde(rename = "type")]
    pub block_type: BlockType,
    #[serde(default)]
    pub indent: u8,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub checked: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub request_id: String,
    pub payload_hash: String,
    pub rev: u64,
    pub created_at: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteDoc {
    pub schema_version: u32,
    pub id: String,
    pub title: String,
    pub color: String,
    pub rev: u64,
    pub archived: bool,
    pub created_at: String,
    pub updated_at: String,
    pub blocks: Vec<Block>,
    #[serde(default)]
    pub receipts: Vec<Receipt>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteSummary {
    pub id: String,
    pub title: String,
    pub color: String,
    pub rev: u64,
    pub archived: bool,
    pub unchecked_count: usize,
    pub block_count: usize,
    pub preview: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockWithParent {
    #[serde(flatten)]
    pub block: Block,
    pub parent_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteReadView {
    pub id: String,
    pub title: String,
    pub color: String,
    pub rev: u64,
    pub content_hash: String,
    pub cas_token: String,
    pub archived: bool,
    pub created_at: String,
    pub updated_at: String,
    pub blocks: Vec<BlockWithParent>,
    pub markdown: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MetaDoc {
    pub schema_version: u32,
    pub active_note_id: String,
    pub note_order: Vec<String>,
    pub max_open_notes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum PatchOp {
    SetTitle {
        title: String,
    },
    SetColor {
        color: String,
    },
    InsertBlock {
        after_block_id: Option<String>,
        block: BlockInput,
    },
    ReplaceBlock {
        block_id: String,
        block: BlockInput,
    },
    SetChecked {
        block_id: String,
        checked: bool,
    },
    RemoveBlock {
        block_id: String,
    },
    MoveBlock {
        block_id: String,
        after_block_id: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteDiff {
    pub note_id: String,
    pub from_rev: u64,
    pub to_rev: u64,
    pub title_changed: Option<(String, String)>,
    pub added: Vec<BlockWithParent>,
    pub removed: Vec<Block>,
    pub updated: Vec<BlockUpdateDiff>,
    pub checked_changed: Vec<CheckChangeDiff>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockUpdateDiff {
    pub block_id: String,
    pub parent_id: Option<String>,
    pub before_parent_id: Option<String>,
    pub after_parent_id: Option<String>,
    pub before_type: BlockType,
    pub after_type: BlockType,
    pub before_text: String,
    pub after_text: String,
    pub before_indent: u8,
    pub after_indent: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckChangeDiff {
    pub block_id: String,
    pub parent_id: Option<String>,
    pub text: String,
    pub before: bool,
    pub after: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeConflict {
    pub block_id: String,
    pub base: Option<Block>,
    pub local: Option<Block>,
    pub remote: Option<Block>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeResult {
    pub merged_blocks: Vec<Block>,
    pub conflicts: Vec<MergeConflict>,
    pub remote_changed_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub rev: u64,
    pub updated_at: String,
    pub block_count: usize,
    pub preview: String,
}

pub fn default_data_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("SLIP_DATA_DIR") {
        if !dir.trim().is_empty() {
            return PathBuf::from(dir);
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if !local.trim().is_empty() {
            return PathBuf::from(local).join("Slip");
        }
    }
    if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        return PathBuf::from(home).join(".slip");
    }
    PathBuf::from(".slip")
}

pub fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn new_block_id() -> String {
    format!("b_{}", &Uuid::new_v4().simple().to_string()[..10])
}

pub fn new_note_id() -> String {
    format!("n_{}", &Uuid::new_v4().simple().to_string()[..10])
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    digest.iter().map(|b| format!("{:02x}", b)).collect()
}

pub fn compute_content_hash(doc: &NoteDoc) -> String {
    #[derive(Serialize)]
    struct SemBlock<'a> {
        id: &'a str,
        #[serde(rename = "type")]
        block_type: BlockType,
        indent: u8,
        text: &'a str,
        checked: bool,
    }
    #[derive(Serialize)]
    struct SemDoc<'a> {
        title: &'a str,
        color: &'a str,
        archived: bool,
        blocks: Vec<SemBlock<'a>>,
    }
    let sem = SemDoc {
        title: &doc.title,
        color: &doc.color,
        archived: doc.archived,
        blocks: doc
            .blocks
            .iter()
            .map(|b| SemBlock {
                id: &b.id,
                block_type: b.block_type,
                indent: b.indent.min(1),
                text: &b.text,
                checked: b.checked,
            })
            .collect(),
    };
    let bytes = serde_json::to_vec(&sem).unwrap_or_default();
    sha256_hex(&bytes)
}

pub fn cas_token(doc: &NoteDoc) -> String {
    let hash = compute_content_hash(doc);
    format!("v{}:{}", doc.rev, &hash[..12])
}

pub fn attach_parents(blocks: &[Block]) -> Vec<BlockWithParent> {
    let mut last_top_id: Option<String> = None;
    let mut out = Vec::with_capacity(blocks.len());
    for b in blocks {
        let indent = b.indent.min(1);
        let parent_id = if indent == 1 {
            last_top_id.clone()
        } else {
            if b.block_type != BlockType::Divider {
                last_top_id = Some(b.id.clone());
            } else {
                last_top_id = None;
            }
            None
        };
        out.push(BlockWithParent {
            block: b.clone(),
            parent_id,
        });
    }
    out
}

pub fn to_markdown(doc: &NoteDoc) -> String {
    let mut lines = Vec::new();
    for b in &doc.blocks {
        let prefix = if b.indent > 0 { "  " } else { "" };
        match b.block_type {
            BlockType::Heading => lines.push(format!("# {}", b.text)),
            BlockType::Check => {
                let mark = if b.checked { "x" } else { " " };
                lines.push(format!("{}- [{}] {}", prefix, mark, b.text));
            }
            BlockType::Divider => lines.push("---".to_string()),
            BlockType::Text => lines.push(format!("{}{}", prefix, b.text)),
        }
    }
    lines.join("\n")
}

pub fn summarize_note(doc: &NoteDoc) -> NoteSummary {
    let unchecked_count = doc
        .blocks
        .iter()
        .filter(|b| b.block_type == BlockType::Check && !b.checked)
        .count();
    let preview = doc
        .blocks
        .iter()
        .find(|b| b.block_type != BlockType::Divider && !b.text.trim().is_empty())
        .map(|b| b.text.trim().chars().take(60).collect())
        .unwrap_or_default();
    NoteSummary {
        id: doc.id.clone(),
        title: doc.title.clone(),
        color: doc.color.clone(),
        rev: doc.rev,
        archived: doc.archived,
        unchecked_count,
        block_count: doc.blocks.len(),
        preview,
        updated_at: doc.updated_at.clone(),
    }
}

pub fn to_read_view(doc: &NoteDoc) -> NoteReadView {
    let content_hash = compute_content_hash(doc);
    let token = format!("v{}:{}", doc.rev, &content_hash[..12]);
    NoteReadView {
        id: doc.id.clone(),
        title: doc.title.clone(),
        color: doc.color.clone(),
        rev: doc.rev,
        content_hash,
        cas_token: token,
        archived: doc.archived,
        created_at: doc.created_at.clone(),
        updated_at: doc.updated_at.clone(),
        blocks: attach_parents(&doc.blocks),
        markdown: to_markdown(doc),
    }
}

pub fn three_way_merge(base: &[Block], local: &[Block], remote: &[Block]) -> MergeResult {
    let base_map: HashMap<&str, &Block> = base.iter().map(|b| (b.id.as_str(), b)).collect();
    let local_map: HashMap<&str, &Block> = local.iter().map(|b| (b.id.as_str(), b)).collect();
    let remote_map: HashMap<&str, &Block> = remote.iter().map(|b| (b.id.as_str(), b)).collect();

    let mut merged = Vec::new();
    let mut conflicts = Vec::new();
    let mut remote_changed_ids = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let sem_eq = |a: &Block, b: &Block| {
        a.block_type == b.block_type
            && a.indent == b.indent
            && a.text == b.text
            && a.checked == b.checked
    };

    // Walk remote order first so external insertions/reorders land naturally,
    // while preserving user's local edits and local-only additions.
    for r in remote {
        seen.insert(r.id.clone());
        match (base_map.get(r.id.as_str()), local_map.get(r.id.as_str())) {
            (Some(b), Some(l)) => {
                let local_changed = !sem_eq(b, l);
                let remote_changed = !sem_eq(b, r);
                if !local_changed && !remote_changed {
                    merged.push((*l).clone());
                } else if local_changed && !remote_changed {
                    merged.push((*l).clone());
                } else if !local_changed && remote_changed {
                    merged.push(r.clone());
                    remote_changed_ids.push(r.id.clone());
                } else if sem_eq(l, r) {
                    merged.push((*l).clone());
                } else {
                    // True same-block conflict: ALWAYS keep user's local edit!
                    merged.push((*l).clone());
                    conflicts.push(MergeConflict {
                        block_id: r.id.clone(),
                        base: Some((*b).clone()),
                        local: Some((*l).clone()),
                        remote: Some(r.clone()),
                    });
                }
            }
            (Some(b), None) => {
                // Local deleted the block. If remote also modified it -> conflict (keep deleted or expose).
                if !sem_eq(b, r) {
                    merged.push(r.clone());
                    conflicts.push(MergeConflict {
                        block_id: r.id.clone(),
                        base: Some((*b).clone()),
                        local: None,
                        remote: Some(r.clone()),
                    });
                }
            }
            (None, Some(l)) => {
                if sem_eq(l, r) {
                    merged.push((*l).clone());
                } else {
                    merged.push((*l).clone());
                    conflicts.push(MergeConflict {
                        block_id: r.id.clone(),
                        base: None,
                        local: Some((*l).clone()),
                        remote: Some(r.clone()),
                    });
                }
            }
            (None, None) => {
                // Newly added by remote
                merged.push(r.clone());
                remote_changed_ids.push(r.id.clone());
            }
        }
    }

    // Append blocks that exist locally but not in remote
    for l in local {
        if seen.contains(&l.id) {
            continue;
        }
        match base_map.get(l.id.as_str()) {
            None => {
                // Newly added locally -> preserve!
                merged.push(l.clone());
            }
            Some(b) => {
                // Remote deleted it. If local modified it -> keep local and flag conflict!
                if !sem_eq(b, l) {
                    merged.push(l.clone());
                    conflicts.push(MergeConflict {
                        block_id: l.id.clone(),
                        base: Some((*b).clone()),
                        local: Some(l.clone()),
                        remote: None,
                    });
                }
            }
        }
    }

    let _ = remote_map;
    MergeResult {
        merged_blocks: merged,
        conflicts,
        remote_changed_ids,
    }
}

pub fn diff_notes(before: &NoteDoc, after: &NoteDoc) -> NoteDiff {
    let before_with_parents = attach_parents(&before.blocks);
    let before_map: HashMap<&str, &BlockWithParent> = before_with_parents
        .iter()
        .map(|bp| (bp.block.id.as_str(), bp))
        .collect();
    let after_with_parents = attach_parents(&after.blocks);
    let after_ids: HashSet<&str> = after.blocks.iter().map(|b| b.id.as_str()).collect();

    let mut added = Vec::new();
    let mut updated = Vec::new();
    let mut checked_changed = Vec::new();

    for ap in &after_with_parents {
        match before_map.get(ap.block.id.as_str()) {
            None => added.push(ap.clone()),
            Some(prev_bp) => {
                let prev = &prev_bp.block;
                if prev.text != ap.block.text
                    || prev.indent != ap.block.indent
                    || prev.block_type != ap.block.block_type
                    || prev_bp.parent_id != ap.parent_id
                {
                    updated.push(BlockUpdateDiff {
                        block_id: ap.block.id.clone(),
                        parent_id: ap.parent_id.clone(),
                        before_parent_id: prev_bp.parent_id.clone(),
                        after_parent_id: ap.parent_id.clone(),
                        before_type: prev.block_type,
                        after_type: ap.block.block_type,
                        before_text: prev.text.clone(),
                        after_text: ap.block.text.clone(),
                        before_indent: prev.indent,
                        after_indent: ap.block.indent,
                    });
                }
                if prev.block_type == BlockType::Check
                    && ap.block.block_type == BlockType::Check
                    && prev.checked != ap.block.checked
                {
                    checked_changed.push(CheckChangeDiff {
                        block_id: ap.block.id.clone(),
                        parent_id: ap.parent_id.clone(),
                        text: ap.block.text.clone(),
                        before: prev.checked,
                        after: ap.block.checked,
                    });
                }
            }
        }
    }

    let removed = before
        .blocks
        .iter()
        .filter(|b| !after_ids.contains(b.id.as_str()))
        .cloned()
        .collect();

    let title_changed = if before.title != after.title {
        Some((before.title.clone(), after.title.clone()))
    } else {
        None
    };

    NoteDiff {
        note_id: after.id.clone(),
        from_rev: before.rev,
        to_rev: after.rev,
        title_changed,
        added,
        removed,
        updated,
        checked_changed,
    }
}

fn validate_note_id(id: &str) -> Result<(), SlipError> {
    if id.is_empty()
        || id.len() > 64
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(SlipError::InvalidDocument(format!("invalid note id: {}", id)));
    }
    Ok(())
}

fn atomic_write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), SlipError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let bytes = serde_json::to_vec_pretty(value)?;
    let tmp = path.with_extension(format!("tmp.{}.{}", std::process::id(), Uuid::new_v4().simple()));
    {
        let mut f = File::create(&tmp)?;
        f.write_all(&bytes)?;
        f.sync_all()?;
    }
    // On Windows, fs::rename fails if target exists; retry safely with remove+rename.
    if let Err(first_err) = fs::rename(&tmp, path) {
        if path.exists() {
            let backup = path.with_extension(format!("bak.{}", Uuid::new_v4().simple()));
            let _ = fs::rename(path, &backup);
            match fs::rename(&tmp, path) {
                Ok(()) => {
                    let _ = fs::remove_file(&backup);
                }
                Err(e) => {
                    let _ = fs::rename(&backup, path);
                    let _ = fs::remove_file(&tmp);
                    return Err(SlipError::Io(e));
                }
            }
        } else {
            let _ = fs::remove_file(&tmp);
            return Err(SlipError::Io(first_err));
        }
    }
    Ok(())
}

fn sanitize_block_input(input: BlockInput, ts: &str) -> Block {
    let id = input
        .id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(new_block_id);
    let indent = match input.block_type {
        BlockType::Heading | BlockType::Divider => 0,
        _ => input.indent.min(1),
    };
    let checked = if input.block_type == BlockType::Check {
        input.checked
    } else {
        false
    };
    let text = if input.block_type == BlockType::Divider {
        String::new()
    } else {
        input.text
    };
    Block {
        id,
        block_type: input.block_type,
        indent,
        text,
        checked,
        updated_at: ts.to_string(),
    }
}

pub struct SlipStore {
    root: PathBuf,
}

impl SlipStore {
    pub fn new(root: PathBuf) -> Result<Self, SlipError> {
        let store = Self { root };
        store.ensure_initialized()?;
        Ok(store)
    }

    pub fn open_default() -> Result<Self, SlipError> {
        Self::new(default_data_dir())
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn notes_dir(&self) -> PathBuf {
        self.root.join("notes")
    }

    fn snapshots_dir(&self, note_id: &str) -> PathBuf {
        self.root.join(".snapshots").join(note_id)
    }

    fn legacy_history_dir(&self, note_id: &str) -> PathBuf {
        self.root.join("history").join(note_id)
    }

    fn archive_dir(&self) -> PathBuf {
        self.root.join("archive")
    }

    fn meta_path(&self) -> PathBuf {
        self.root.join("meta.json")
    }

    fn note_path(&self, note_id: &str) -> PathBuf {
        self.notes_dir().join(format!("{}.json", note_id))
    }

    fn lock(&self) -> Result<File, SlipError> {
        fs::create_dir_all(&self.root)?;
        let lock_file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(self.root.join(".lock"))?;
        lock_file.lock_exclusive()?;
        Ok(lock_file)
    }

    fn ensure_initialized(&self) -> Result<(), SlipError> {
        let _guard = self.lock()?;
        fs::create_dir_all(self.notes_dir())?;
        fs::create_dir_all(self.root.join(".snapshots"))?;
        fs::create_dir_all(self.archive_dir())?;

        if !self.meta_path().exists() {
            let ts = now_iso();
            let defaults = [
                ("today", "今日", "amber"),
                ("scratch", "随手记", "violet"),
                ("temp", "临时", "slate"),
            ];
            let mut order = Vec::new();
            for (id, title, color) in defaults {
                order.push(id.to_string());
                let doc = NoteDoc {
                    schema_version: SCHEMA_VERSION,
                    id: id.to_string(),
                    title: title.to_string(),
                    color: color.to_string(),
                    rev: 1,
                    archived: false,
                    created_at: ts.clone(),
                    updated_at: ts.clone(),
                    blocks: vec![Block {
                        id: new_block_id(),
                        block_type: BlockType::Text,
                        indent: 0,
                        text: String::new(),
                        checked: false,
                        updated_at: ts.clone(),
                    }],
                    receipts: Vec::new(),
                };
                self.write_note_with_history(&doc)?;
            }
            let meta = MetaDoc {
                schema_version: SCHEMA_VERSION,
                active_note_id: "today".to_string(),
                note_order: order,
                max_open_notes: MAX_OPEN_NOTES,
            };
            atomic_write_json(&self.meta_path(), &meta)?;
        }
        Ok(())
    }

    fn load_meta_unlocked(&self) -> Result<MetaDoc, SlipError> {
        let data = fs::read_to_string(self.meta_path())?;
        Ok(serde_json::from_str(&data)?)
    }

    fn load_note_unlocked(&self, note_id: &str) -> Result<NoteDoc, SlipError> {
        validate_note_id(note_id)?;
        let path = self.note_path(note_id);
        if !path.exists() {
            return Err(SlipError::NotFound(note_id.to_string()));
        }
        let data = fs::read_to_string(&path)?;
        Ok(serde_json::from_str(&data)?)
    }

    fn write_note_with_history(&self, doc: &NoteDoc) -> Result<(), SlipError> {
        atomic_write_json(&self.note_path(&doc.id), doc)?;
        let sdir = self.snapshots_dir(&doc.id);
        fs::create_dir_all(&sdir)?;
        let spath = sdir.join(format!("rev-{:06}.json", doc.rev));
        atomic_write_json(&spath, doc)?;
        self.prune_snapshots(&sdir)?;
        Ok(())
    }

    fn prune_snapshots(&self, sdir: &Path) -> Result<(), SlipError> {
        let mut files: Vec<PathBuf> = fs::read_dir(sdir)?
            .filter_map(|e| e.ok().map(|x| x.path()))
            .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("json"))
            .collect();
        files.sort();
        // Enforce hard cap of MAX_SNAPSHOTS_PER_NOTE (120)
        if files.len() > MAX_SNAPSHOTS_PER_NOTE {
            let drop_n = files.len() - MAX_SNAPSHOTS_PER_NOTE;
            for old in files.drain(0..drop_n) {
                let _ = fs::remove_file(old);
            }
        }
        // Beyond MIN_SNAPSHOTS_KEPT (20), prune snapshots older than SNAPSHOT_RETENTION_HOURS (48h)
        if files.len() > MIN_SNAPSHOTS_KEPT {
            let cutoff = std::time::SystemTime::now()
                .checked_sub(std::time::Duration::from_secs(
                    (SNAPSHOT_RETENTION_HOURS as u64) * 3600,
                ))
                .unwrap_or(std::time::UNIX_EPOCH);
            let candidates = files.len() - MIN_SNAPSHOTS_KEPT;
            for p in files.into_iter().take(candidates) {
                if let Ok(meta) = fs::metadata(&p) {
                    if let Ok(modified) = meta.modified() {
                        if modified < cutoff {
                            let _ = fs::remove_file(p);
                        }
                    }
                }
            }
        }
        Ok(())
    }

    fn count_open_notes_unlocked(&self, meta: &MetaDoc) -> usize {
        meta.note_order
            .iter()
            .filter_map(|id| self.load_note_unlocked(id).ok())
            .filter(|d| !d.archived)
            .count()
    }

    fn check_cas(doc: &NoteDoc, expected_rev: Option<u64>, expected_token: Option<&str>) -> Result<(), SlipError> {
        let current_tok = cas_token(doc);
        if let Some(exp) = expected_rev {
            if doc.rev != exp {
                return Err(SlipError::Conflict {
                    expected_rev: exp,
                    current_rev: doc.rev,
                    current_token: current_tok,
                });
            }
        }
        if let Some(tok) = expected_token {
            if tok != current_tok {
                return Err(SlipError::Conflict {
                    expected_rev: expected_rev.unwrap_or(0),
                    current_rev: doc.rev,
                    current_token: current_tok,
                });
            }
        }
        Ok(())
    }

    fn check_receipt(doc: &NoteDoc, request_id: Option<&str>, payload_hash: &str) -> Result<bool, SlipError> {
        if let Some(req_id) = request_id {
            if let Some(existing) = doc.receipts.iter().find(|r| r.request_id == req_id) {
                if existing.payload_hash == payload_hash {
                    return Ok(true);
                }
                return Err(SlipError::IdempotencyMismatch(req_id.to_string()));
            }
        }
        Ok(false)
    }

    fn record_receipt(doc: &mut NoteDoc, request_id: Option<String>, payload_hash: String) {
        let now = Utc::now();
        let cutoff = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        doc.receipts.retain(|r| r.expires_at > cutoff);
        if let Some(req_id) = request_id {
            let expires = (now + Duration::days(RECEIPT_RETENTION_DAYS))
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            doc.receipts.push(Receipt {
                request_id: req_id,
                payload_hash,
                rev: doc.rev,
                created_at: cutoff,
                expires_at: expires,
            });
            if doc.receipts.len() > 200 {
                let drop_n = doc.receipts.len() - 200;
                doc.receipts.drain(0..drop_n);
            }
        }
    }

    pub fn get_meta(&self) -> Result<MetaDoc, SlipError> {
        let _guard = self.lock()?;
        self.load_meta_unlocked()
    }

    pub fn set_active_note(&self, note_id: &str) -> Result<MetaDoc, SlipError> {
        let _guard = self.lock()?;
        let _ = self.load_note_unlocked(note_id)?;
        let mut meta = self.load_meta_unlocked()?;
        meta.active_note_id = note_id.to_string();
        atomic_write_json(&self.meta_path(), &meta)?;
        Ok(meta)
    }

    pub fn reorder_notes(&self, note_order: Vec<String>) -> Result<MetaDoc, SlipError> {
        let _guard = self.lock()?;
        let mut meta = self.load_meta_unlocked()?;
        let mut next_order = Vec::new();
        let mut seen = HashSet::new();
        for id in note_order {
            if seen.contains(&id) {
                continue;
            }
            if self.note_path(&id).exists() {
                seen.insert(id.clone());
                next_order.push(id);
            }
        }
        for id in &meta.note_order {
            if !seen.contains(id) && self.note_path(id).exists() {
                seen.insert(id.clone());
                next_order.push(id.clone());
            }
        }
        meta.note_order = next_order;
        atomic_write_json(&self.meta_path(), &meta)?;
        Ok(meta)
    }

    /// Permanently delete a note (strictly for GUI; never exposed on CLI/MCP).
    /// Enforces CAS on expected_rev and guarantees at least 1 open note remains
    /// when deleting an active (non-archived) note. Archived notes are freely deletable.
    pub fn delete_note(&self, note_id: &str, expected_rev: u64) -> Result<MetaDoc, SlipError> {
        let _guard = self.lock()?;
        let doc = self.load_note_unlocked(note_id)?;
        Self::check_cas(&doc, Some(expected_rev), None)?;

        let mut meta = self.load_meta_unlocked()?;
        if !doc.archived {
            let open_count = self.count_open_notes_unlocked(&meta);
            if open_count <= 1 {
                return Err(SlipError::LimitExceeded(
                    "At least 1 open note must remain".into(),
                ));
            }
        }

        let _ = fs::remove_file(self.note_path(note_id));
        let _ = fs::remove_dir_all(self.snapshots_dir(note_id));
        let _ = fs::remove_dir_all(self.legacy_history_dir(note_id));

        meta.note_order.retain(|id| id != note_id);
        if meta.active_note_id == note_id {
            if let Some(next_id) = meta
                .note_order
                .iter()
                .find(|id| self.load_note_unlocked(id).map(|d| !d.archived).unwrap_or(false))
            {
                meta.active_note_id = next_id.clone();
            }
        }
        atomic_write_json(&self.meta_path(), &meta)?;
        Ok(meta)
    }

    pub fn list_notes(&self, include_archived: bool) -> Result<Vec<NoteSummary>, SlipError> {
        let _guard = self.lock()?;
        let meta = self.load_meta_unlocked()?;
        let mut map: HashMap<String, NoteDoc> = HashMap::new();
        for entry in fs::read_dir(self.notes_dir())? {
            let path = entry?.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            if let Ok(text) = fs::read_to_string(&path) {
                if let Ok(doc) = serde_json::from_str::<NoteDoc>(&text) {
                    if include_archived || !doc.archived {
                        map.insert(doc.id.clone(), doc);
                    }
                }
            }
        }
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for id in &meta.note_order {
            if let Some(doc) = map.get(id) {
                seen.insert(id.clone());
                out.push(summarize_note(doc));
            }
        }
        let mut rest: Vec<&NoteDoc> = map
            .values()
            .filter(|d| !seen.contains(&d.id))
            .collect();
        rest.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        for doc in rest {
            out.push(summarize_note(doc));
        }
        Ok(out)
    }

    pub fn read_note(&self, note_id: &str) -> Result<NoteReadView, SlipError> {
        let _guard = self.lock()?;
        let doc = self.load_note_unlocked(note_id)?;
        Ok(to_read_view(&doc))
    }

    pub fn create_note(
        &self,
        title: String,
        color: Option<String>,
        blocks: Vec<BlockInput>,
        request_id: Option<String>,
    ) -> Result<NoteReadView, SlipError> {
        let _guard = self.lock()?;
        let mut meta = self.load_meta_unlocked()?;
        let open_count = meta
            .note_order
            .iter()
            .filter_map(|id| self.load_note_unlocked(id).ok())
            .filter(|d| !d.archived)
            .count();
        if open_count >= meta.max_open_notes {
            return Err(SlipError::LimitExceeded(format!(
                "Maximum {} open notes reached; archive one first",
                meta.max_open_notes
            )));
        }

        let payload_hash = sha256_hex(&serde_json::to_vec(&(&title, &color, &blocks))?);
        let id = if let Some(ref req_id) = request_id {
            let derived = format!("n_{}", &sha256_hex(req_id.as_bytes())[..10]);
            if let Ok(existing) = self.load_note_unlocked(&derived) {
                if Self::check_receipt(&existing, Some(req_id), &payload_hash)? {
                    return Ok(to_read_view(&existing));
                }
            }
            derived
        } else {
            new_note_id()
        };

        let ts = now_iso();
        let mut final_blocks: Vec<Block> = blocks
            .into_iter()
            .map(|b| sanitize_block_input(b, &ts))
            .collect();
        if final_blocks.is_empty() {
            final_blocks.push(Block {
                id: new_block_id(),
                block_type: BlockType::Text,
                indent: 0,
                text: String::new(),
                checked: false,
                updated_at: ts.clone(),
            });
        }
        let mut doc = NoteDoc {
            schema_version: SCHEMA_VERSION,
            id: id.clone(),
            title: if title.trim().is_empty() {
                "新便签".to_string()
            } else {
                title.trim().to_string()
            },
            color: color.unwrap_or_else(|| "amber".to_string()),
            rev: 1,
            archived: false,
            created_at: ts.clone(),
            updated_at: ts,
            blocks: final_blocks,
            receipts: Vec::new(),
        };
        Self::record_receipt(&mut doc, request_id, payload_hash);
        self.write_note_with_history(&doc)?;

        if !meta.note_order.contains(&id) {
            meta.note_order.push(id.clone());
        }
        meta.active_note_id = id;
        atomic_write_json(&self.meta_path(), &meta)?;
        Ok(to_read_view(&doc))
    }

    /// Full blocks save from GUI editor (uses CAS; returns MergeResult on conflict if needed).
    pub fn save_blocks(
        &self,
        note_id: &str,
        expected_rev: u64,
        blocks: Vec<BlockInput>,
        title: Option<String>,
        color: Option<String>,
        request_id: Option<String>,
    ) -> Result<NoteReadView, SlipError> {
        let _guard = self.lock()?;
        let mut doc = self.load_note_unlocked(note_id)?;
        let payload_hash = sha256_hex(&serde_json::to_vec(&(&blocks, &title, &color))?);
        if Self::check_receipt(&doc, request_id.as_deref(), &payload_hash)? {
            return Ok(to_read_view(&doc));
        }
        Self::check_cas(&doc, Some(expected_rev), None)?;

        let ts = now_iso();
        let prev_map: HashMap<String, Block> =
            doc.blocks.iter().map(|b| (b.id.clone(), b.clone())).collect();
        let mut new_blocks = Vec::with_capacity(blocks.len().max(1));
        for b in blocks {
            let mut sanitized = sanitize_block_input(b, &ts);
            if let Some(prev) = prev_map.get(&sanitized.id) {
                if prev.block_type == sanitized.block_type
                    && prev.indent == sanitized.indent
                    && prev.text == sanitized.text
                    && prev.checked == sanitized.checked
                {
                    sanitized.updated_at = prev.updated_at.clone();
                }
            }
            new_blocks.push(sanitized);
        }
        if new_blocks.is_empty() {
            new_blocks.push(Block {
                id: new_block_id(),
                block_type: BlockType::Text,
                indent: 0,
                text: String::new(),
                checked: false,
                updated_at: ts.clone(),
            });
        }
        let old_hash = compute_content_hash(&doc);
        if let Some(t) = title {
            if !t.trim().is_empty() {
                doc.title = t.trim().to_string();
            }
        }
        if let Some(c) = color {
            doc.color = c;
        }
        doc.blocks = new_blocks;
        let new_hash = compute_content_hash(&doc);
        if new_hash == old_hash {
            return Ok(to_read_view(&doc));
        }
        doc.rev += 1;
        doc.updated_at = ts;
        Self::record_receipt(&mut doc, request_id, payload_hash);
        self.write_note_with_history(&doc)?;
        Ok(to_read_view(&doc))
    }

    pub fn patch_note(
        &self,
        note_id: &str,
        expected_rev: Option<u64>,
        expected_token: Option<&str>,
        operations: Vec<PatchOp>,
        request_id: Option<String>,
    ) -> Result<NoteReadView, SlipError> {
        let _guard = self.lock()?;
        let mut doc = self.load_note_unlocked(note_id)?;
        let payload_hash = sha256_hex(&serde_json::to_vec(&operations)?);
        if Self::check_receipt(&doc, request_id.as_deref(), &payload_hash)? {
            return Ok(to_read_view(&doc));
        }
        Self::check_cas(&doc, expected_rev, expected_token)?;

        let ts = now_iso();
        for op in operations {
            match op {
                PatchOp::SetTitle { title } => {
                    if title.trim().is_empty() {
                        return Err(SlipError::InvalidDocument("title cannot be empty".into()));
                    }
                    doc.title = title.trim().to_string();
                }
                PatchOp::SetColor { color } => {
                    doc.color = color;
                }
                PatchOp::InsertBlock {
                    after_block_id,
                    block,
                } => {
                    let b = sanitize_block_input(block, &ts);
                    match after_block_id {
                        None => doc.blocks.insert(0, b),
                        Some(ref after_id) => {
                            let idx = doc
                                .blocks
                                .iter()
                                .position(|x| &x.id == after_id)
                                .ok_or_else(|| {
                                    SlipError::NotFound(format!("block {}", after_id))
                                })?;
                            doc.blocks.insert(idx + 1, b);
                        }
                    }
                }
                PatchOp::ReplaceBlock { block_id, block } => {
                    let idx = doc
                        .blocks
                        .iter()
                        .position(|x| x.id == block_id)
                        .ok_or_else(|| SlipError::NotFound(format!("block {}", block_id)))?;
                    let mut replacement = sanitize_block_input(block, &ts);
                    replacement.id = block_id; // Preserve stable block ID!
                    doc.blocks[idx] = replacement;
                }
                PatchOp::SetChecked { block_id, checked } => {
                    let b = doc
                        .blocks
                        .iter_mut()
                        .find(|x| x.id == block_id)
                        .ok_or_else(|| SlipError::NotFound(format!("block {}", block_id)))?;
                    if b.block_type != BlockType::Check {
                        return Err(SlipError::InvalidDocument(format!(
                            "block {} is not a check block",
                            block_id
                        )));
                    }
                    b.checked = checked;
                    b.updated_at = ts.clone();
                }
                PatchOp::RemoveBlock { block_id } => {
                    let before_len = doc.blocks.len();
                    doc.blocks.retain(|x| x.id != block_id);
                    if doc.blocks.len() == before_len {
                        return Err(SlipError::NotFound(format!("block {}", block_id)));
                    }
                }
                PatchOp::MoveBlock {
                    block_id,
                    after_block_id,
                } => {
                    let idx = doc
                        .blocks
                        .iter()
                        .position(|x| x.id == block_id)
                        .ok_or_else(|| SlipError::NotFound(format!("block {}", block_id)))?;
                    let item = doc.blocks.remove(idx);
                    match after_block_id {
                        None => doc.blocks.insert(0, item),
                        Some(ref after_id) => {
                            let pos = doc
                                .blocks
                                .iter()
                                .position(|x| &x.id == after_id)
                                .ok_or_else(|| {
                                    SlipError::NotFound(format!("block {}", after_id))
                                })?;
                            doc.blocks.insert(pos + 1, item);
                        }
                    }
                }
            }
        }

        if doc.blocks.is_empty() {
            doc.blocks.push(Block {
                id: new_block_id(),
                block_type: BlockType::Text,
                indent: 0,
                text: String::new(),
                checked: false,
                updated_at: ts.clone(),
            });
        }

        doc.rev += 1;
        doc.updated_at = ts;
        Self::record_receipt(&mut doc, request_id, payload_hash);
        self.write_note_with_history(&doc)?;
        Ok(to_read_view(&doc))
    }

    pub fn append_blocks(
        &self,
        note_id: &str,
        expected_rev: Option<u64>,
        expected_token: Option<&str>,
        blocks: Vec<BlockInput>,
        request_id: Option<String>,
    ) -> Result<NoteReadView, SlipError> {
        let _guard = self.lock()?;
        let mut doc = self.load_note_unlocked(note_id)?;
        let payload_hash = sha256_hex(&serde_json::to_vec(&blocks)?);
        if Self::check_receipt(&doc, request_id.as_deref(), &payload_hash)? {
            return Ok(to_read_view(&doc));
        }
        Self::check_cas(&doc, expected_rev, expected_token)?;

        let ts = now_iso();
        // Drop trailing single empty placeholder block if note was blank
        if doc.blocks.len() == 1
            && doc.blocks[0].block_type == BlockType::Text
            && doc.blocks[0].text.trim().is_empty()
        {
            doc.blocks.clear();
        }
        for b in blocks {
            doc.blocks.push(sanitize_block_input(b, &ts));
        }
        doc.rev += 1;
        doc.updated_at = ts;
        Self::record_receipt(&mut doc, request_id, payload_hash);
        self.write_note_with_history(&doc)?;
        Ok(to_read_view(&doc))
    }

    pub fn replace_note(
        &self,
        note_id: &str,
        expected_rev: Option<u64>,
        expected_token: Option<&str>,
        blocks: Vec<BlockInput>,
        archive_previous: bool,
        request_id: Option<String>,
    ) -> Result<NoteReadView, SlipError> {
        let _guard = self.lock()?;
        let mut doc = self.load_note_unlocked(note_id)?;
        let payload_hash = sha256_hex(&serde_json::to_vec(&(&blocks, archive_previous))?);
        if Self::check_receipt(&doc, request_id.as_deref(), &payload_hash)? {
            return Ok(to_read_view(&doc));
        }
        Self::check_cas(&doc, expected_rev, expected_token)?;

        if archive_previous {
            let stamp = Utc::now().format("%Y%m%d-%H%M%S");
            let arch_path = self
                .archive_dir()
                .join(format!("{}-rev{}-{}.json", doc.id, doc.rev, stamp));
            atomic_write_json(&arch_path, &doc)?;
        }

        let ts = now_iso();
        let mut new_blocks: Vec<Block> = blocks
            .into_iter()
            .map(|b| sanitize_block_input(b, &ts))
            .collect();
        if new_blocks.is_empty() {
            new_blocks.push(Block {
                id: new_block_id(),
                block_type: BlockType::Text,
                indent: 0,
                text: String::new(),
                checked: false,
                updated_at: ts.clone(),
            });
        }
        doc.blocks = new_blocks;
        doc.rev += 1;
        doc.updated_at = ts;
        Self::record_receipt(&mut doc, request_id, payload_hash);
        self.write_note_with_history(&doc)?;
        Ok(to_read_view(&doc))
    }

    pub fn archive_note(
        &self,
        note_id: &str,
        expected_rev: Option<u64>,
        expected_token: Option<&str>,
        archived: bool,
        request_id: Option<String>,
    ) -> Result<NoteReadView, SlipError> {
        let _guard = self.lock()?;
        let mut doc = self.load_note_unlocked(note_id)?;
        let payload_hash = sha256_hex(&serde_json::to_vec(&archived)?);
        if Self::check_receipt(&doc, request_id.as_deref(), &payload_hash)? {
            return Ok(to_read_view(&doc));
        }
        Self::check_cas(&doc, expected_rev, expected_token)?;

        if archived && !doc.archived {
            let meta = self.load_meta_unlocked()?;
            let open_count = self.count_open_notes_unlocked(&meta);
            if open_count <= 1 {
                return Err(SlipError::LimitExceeded(
                    "At least 1 open note must remain".into(),
                ));
            }
        }

        if !archived && doc.archived {
            let meta = self.load_meta_unlocked()?;
            let open_count = self.count_open_notes_unlocked(&meta);
            if open_count >= meta.max_open_notes {
                return Err(SlipError::LimitExceeded(format!(
                    "Maximum {} open notes reached",
                    meta.max_open_notes
                )));
            }
        }

        doc.archived = archived;
        doc.rev += 1;
        doc.updated_at = now_iso();
        Self::record_receipt(&mut doc, request_id, payload_hash);
        self.write_note_with_history(&doc)?;

        let mut meta = self.load_meta_unlocked()?;
        if !archived && !meta.note_order.contains(&doc.id) {
            meta.note_order.push(doc.id.clone());
        }
        if archived && meta.active_note_id == doc.id {
            if let Some(next_id) = meta
                .note_order
                .iter()
                .find(|id| *id != &doc.id && self.load_note_unlocked(id).map(|d| !d.archived).unwrap_or(false))
            {
                meta.active_note_id = next_id.clone();
            }
        }
        atomic_write_json(&self.meta_path(), &meta)?;
        Ok(to_read_view(&doc))
    }

    pub fn note_diff(&self, note_id: &str, since_rev: u64) -> Result<NoteDiff, SlipError> {
        let _guard = self.lock()?;
        let current = self.load_note_unlocked(note_id)?;
        let spath = self
            .snapshots_dir(note_id)
            .join(format!("rev-{:06}.json", since_rev));
        let lpath = self
            .legacy_history_dir(note_id)
            .join(format!("rev-{:06}.json", since_rev));
        let snap_path = if spath.exists() {
            spath
        } else if lpath.exists() {
            lpath
        } else {
            return Err(SlipError::SnapshotExpired(format!(
                "snapshot {} rev {} expired or unavailable",
                note_id, since_rev
            )));
        };
        let before: NoteDoc = serde_json::from_str(&fs::read_to_string(&snap_path)?)?;
        Ok(diff_notes(&before, &current))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn blk(id: &str, t: BlockType, indent: u8, text: &str, checked: bool) -> Block {
        Block {
            id: id.into(),
            block_type: t,
            indent,
            text: text.into(),
            checked,
            updated_at: "2026-12-18T00:00:00.000Z".into(),
        }
    }

    #[test]
    fn initializes_three_default_notes_and_enforces_cap_7() {
        let dir = tempdir().unwrap();
        let store = SlipStore::new(dir.path().to_path_buf()).unwrap();
        let list = store.list_notes(false).unwrap();
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].id, "today");

        for i in 0..4 {
            store
                .create_note(format!("Tab {}", i), None, vec![], None)
                .unwrap();
        }
        assert_eq!(store.list_notes(false).unwrap().len(), 7);
        let err = store.create_note("Tab 8".into(), None, vec![], None).unwrap_err();
        assert_eq!(err.code(), "LIMIT_EXCEEDED");
    }

    #[test]
    fn cas_conflict_idempotency_and_diff_with_parent_indent() {
        let dir = tempdir().unwrap();
        let store = SlipStore::new(dir.path().to_path_buf()).unwrap();
        let v1 = store.read_note("today").unwrap();
        assert_eq!(v1.rev, 1);

        let v2 = store
            .replace_note(
                "today",
                Some(1),
                None,
                vec![
                    BlockInput {
                        id: Some("b_p1".into()),
                        block_type: BlockType::Check,
                        indent: 0,
                        text: "Finish experiment".into(),
                        checked: false,
                    },
                    BlockInput {
                        id: Some("b_c1".into()),
                        block_type: BlockType::Text,
                        indent: 1,
                        text: "First note".into(),
                        checked: false,
                    },
                ],
                false,
                Some("req-init".into()),
            )
            .unwrap();
        assert_eq!(v2.rev, 2);
        assert_eq!(v2.blocks[1].parent_id.as_deref(), Some("b_p1"));

        // Replay exact same request_id + payload -> idempotent no-op!
        let v2_replay = store
            .replace_note(
                "today",
                Some(1),
                None,
                vec![
                    BlockInput {
                        id: Some("b_p1".into()),
                        block_type: BlockType::Check,
                        indent: 0,
                        text: "Finish experiment".into(),
                        checked: false,
                    },
                    BlockInput {
                        id: Some("b_c1".into()),
                        block_type: BlockType::Text,
                        indent: 1,
                        text: "First note".into(),
                        checked: false,
                    },
                ],
                false,
                Some("req-init".into()),
            )
            .unwrap();
        assert_eq!(v2_replay.rev, 2);

        // Stale rev with new request_id -> CONFLICT
        let conflict = store
            .patch_note(
                "today",
                Some(1),
                None,
                vec![PatchOp::SetChecked {
                    block_id: "b_p1".into(),
                    checked: true,
                }],
                Some("req-stale".into()),
            )
            .unwrap_err();
        assert_eq!(conflict.code(), "CONFLICT");

        // Valid patch: check parent + add indented sub-note
        let v3 = store
            .patch_note(
                "today",
                Some(2),
                None,
                vec![
                    PatchOp::SetChecked {
                        block_id: "b_p1".into(),
                        checked: true,
                    },
                    PatchOp::InsertBlock {
                        after_block_id: Some("b_c1".into()),
                        block: BlockInput {
                            id: Some("b_c2".into()),
                            block_type: BlockType::Text,
                            indent: 1,
                            text: "Bottleneck in L2".into(),
                            checked: false,
                        },
                    },
                ],
                Some("req-check".into()),
            )
            .unwrap();
        assert_eq!(v3.rev, 3);

        let diff = store.note_diff("today", 2).unwrap();
        assert_eq!(diff.checked_changed.len(), 1);
        assert_eq!(diff.checked_changed[0].after, true);
        assert_eq!(diff.added.len(), 1);
        assert_eq!(diff.added[0].parent_id.as_deref(), Some("b_p1"));
        assert_eq!(diff.added[0].block.text, "Bottleneck in L2");
    }

    #[test]
    fn three_way_merge_merges_distinct_blocks_and_protects_local_on_conflict() {
        let base = vec![
            blk("b1", BlockType::Check, 0, "Task A", false),
            blk("b2", BlockType::Check, 0, "Task B", false),
        ];
        // User edits b1 locally and adds local b3; Agent updates b2 and adds b4
        let local = vec![
            blk("b1", BlockType::Check, 0, "Task A (user typing)", false),
            blk("b2", BlockType::Check, 0, "Task B", false),
            blk("b3", BlockType::Text, 0, "User new note", false),
        ];
        let remote = vec![
            blk("b1", BlockType::Check, 0, "Task A", false),
            blk("b2", BlockType::Check, 0, "Task B (agent updated)", true),
            blk("b4", BlockType::Check, 0, "Agent new item", false),
        ];
        let res = three_way_merge(&base, &local, &remote);
        assert!(res.conflicts.is_empty());
        assert_eq!(res.merged_blocks.len(), 4);
        assert_eq!(res.merged_blocks.iter().find(|b| b.id == "b1").unwrap().text, "Task A (user typing)");
        assert_eq!(res.merged_blocks.iter().find(|b| b.id == "b2").unwrap().checked, true);
        assert!(res.merged_blocks.iter().any(|b| b.id == "b3"));
        assert!(res.merged_blocks.iter().any(|b| b.id == "b4"));

        // True same-block conflict -> local ALWAYS preserved + conflict emitted
        let remote_conflict = vec![
            blk("b1", BlockType::Check, 0, "Task A (agent changed)", false),
            blk("b2", BlockType::Check, 0, "Task B", false),
        ];
        let c = three_way_merge(&base, &local, &remote_conflict);
        assert_eq!(c.conflicts.len(), 1);
        assert_eq!(c.conflicts[0].block_id, "b1");
        assert_eq!(c.merged_blocks.iter().find(|b| b.id == "b1").unwrap().text, "Task A (user typing)");
    }

    #[test]
    fn delete_cas_last_open_guard_reorder_and_snapshot_expired() {
        let dir = tempdir().unwrap();
        let store = SlipStore::new(dir.path().to_path_buf()).unwrap();

        // Missing note -> NOT_FOUND, missing snapshot on existing note -> SNAPSHOT_EXPIRED
        assert_eq!(store.note_diff("no_such_note", 1).unwrap_err().code(), "NOT_FOUND");
        assert_eq!(store.note_diff("today", 99).unwrap_err().code(), "SNAPSHOT_EXPIRED");

        // Reorder tabs
        let meta = store
            .reorder_notes(vec!["temp".into(), "today".into(), "scratch".into()])
            .unwrap();
        assert_eq!(meta.note_order, vec!["temp", "today", "scratch"]);

        // CAS conflict aborts delete
        let _ = store
            .append_blocks(
                "temp",
                Some(1),
                None,
                vec![BlockInput {
                    id: None,
                    block_type: BlockType::Text,
                    indent: 0,
                    text: "External update".into(),
                    checked: false,
                }],
                None,
            )
            .unwrap();
        assert_eq!(store.delete_note("temp", 1).unwrap_err().code(), "CONFLICT");

        // Archive scratch, delete temp, then last open note ("today") cannot be archived or deleted
        let arch = store.archive_note("scratch", Some(1), None, true, None).unwrap();
        store.delete_note("temp", 2).unwrap();
        assert_eq!(
            store.archive_note("today", Some(1), None, true, None).unwrap_err().code(),
            "LIMIT_EXCEEDED"
        );
        assert_eq!(store.delete_note("today", 1).unwrap_err().code(), "LIMIT_EXCEEDED");

        // Archived note IS freely deletable even when only 1 open note remains!
        store.delete_note("scratch", arch.rev).unwrap();
        assert_eq!(store.list_notes(true).unwrap().len(), 1);
    }

    #[test]
    fn diff_detects_pure_reparenting_and_block_type_change() {
        let dir = tempdir().unwrap();
        let store = SlipStore::new(dir.path().to_path_buf()).unwrap();
        let _ = store
            .replace_note(
                "today",
                Some(1),
                None,
                vec![
                    BlockInput {
                        id: Some("b_t1".into()),
                        block_type: BlockType::Check,
                        indent: 0,
                        text: "Task 1".into(),
                        checked: false,
                    },
                    BlockInput {
                        id: Some("b_note".into()),
                        block_type: BlockType::Text,
                        indent: 1,
                        text: "Attached note".into(),
                        checked: false,
                    },
                    BlockInput {
                        id: Some("b_t2".into()),
                        block_type: BlockType::Check,
                        indent: 0,
                        text: "Task 2".into(),
                        checked: false,
                    },
                ],
                false,
                None,
            )
            .unwrap();

        // Pure re-parenting: move b_note under b_t2 without changing its text or indent,
        // AND change b_t2 from check -> text
        let _ = store
            .patch_note(
                "today",
                Some(2),
                None,
                vec![
                    PatchOp::MoveBlock {
                        block_id: "b_note".into(),
                        after_block_id: Some("b_t2".into()),
                    },
                    PatchOp::ReplaceBlock {
                        block_id: "b_t2".into(),
                        block: BlockInput {
                            id: Some("b_t2".into()),
                            block_type: BlockType::Text,
                            indent: 0,
                            text: "Task 2".into(),
                            checked: false,
                        },
                    },
                ],
                None,
            )
            .unwrap();

        let diff = store.note_diff("today", 2).unwrap();
        let reparented = diff.updated.iter().find(|u| u.block_id == "b_note").unwrap();
        assert_eq!(reparented.before_parent_id.as_deref(), Some("b_t1"));
        assert_eq!(reparented.after_parent_id.as_deref(), Some("b_t2"));
        let retyped = diff.updated.iter().find(|u| u.block_id == "b_t2").unwrap();
        assert_eq!(retyped.before_type, BlockType::Check);
        assert_eq!(retyped.after_type, BlockType::Text);
    }
}
