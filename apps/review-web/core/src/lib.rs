//! review-core：按日提取 pi 会话记录的纯函数层。
//!
//! 输入是会话文件的字节，输出是普通结构体。不打开文件、不建索引、不知道 HTTP。
//! 设计与实测见 docs/design/review-web/DAY-EXTRACT.md。

pub mod agy;
pub mod branch;
pub mod canonical;
pub mod extract;
pub mod fingerprint;
pub mod lines;
pub mod trajectory;

pub use agy::{extract_agy, head_created_at_agy, index_agy, strip_user_request_wrapper, AgyMeta};
pub use branch::{mainline, Node};
pub use canonical::{extract_pi_parent_id, pi_to_canonical, to_workspace_uri, CanonicalExtract, LlmTelemetry, QaTurn};
pub use extract::{extract, parse_listed_skills, time_range, LlmStats, SessionExtract, SkillRef, TimeRange};
pub use fingerprint::Fingerprint;
pub use lines::{classify, entry_timestamp, id_and_parent, split_lines, Kind, Span};
pub use trajectory::{index, tail_slice, LineIndex, LineKind, Slice, TrajectoryIndex, TurnIndex};
