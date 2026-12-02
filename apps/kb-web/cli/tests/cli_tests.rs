use std::fs;
use std::process::Command;

use kb_engine::{create_kb_engine, path_to_file_uri, KbEngineOptions};
use tempfile::TempDir;

fn kb_bin() -> &'static str {
    env!("CARGO_BIN_EXE_kb")
}

#[test]
fn test_cli_full_lifecycle_plain_text_and_exit_codes() {
    let tmp = TempDir::new().unwrap();
    let ursi = TempDir::new().unwrap();
    let repo_path = tmp.path().to_str().unwrap();

    // 1. Bad location URI -> exit 2
    let bad_uri = Command::new(kb_bin())
        .env("URSI_HOME", ursi.path())
        .args(["--repo", "ssh://remote/tmp/kb", "check"])
        .output()
        .unwrap();
    assert_eq!(bad_uri.status.code(), Some(2));

    // 2. Empty uninitialized repo read -> exit 0
    let empty_check = Command::new(kb_bin())
        .env("URSI_HOME", ursi.path())
        .args(["--repo", repo_path, "check"])
        .output()
        .unwrap();
    assert_eq!(empty_check.status.code(), Some(0));

    // 3. kb show nonexistent -> exit 2
    let not_found = Command::new(kb_bin())
        .env("URSI_HOME", ursi.path())
        .args(["--repo", repo_path, "show", "999"])
        .output()
        .unwrap();
    assert_eq!(not_found.status.code(), Some(2));

    // 4. kb submit --dry-run from --ops-json file -> exit 0, no files written
    let ops_file = tmp.path().join("ops.json");
    fs::write(
        &ops_file,
        r#"[
          {
            "op": "create_card",
            "tempId": "$c1",
            "card": {
              "title": "CLI测试卡",
              "cues": ["CLIToken"],
              "refs": [],
              "body": "这是一段用于测试 CLI 提交闭环的原子论述正文内容，确保检索与点读完全正常且不产生任何 ANSI 颜色控制字符或表格边框符号，保证无状态 Agent 解析稳定。"
            }
          }
        ]"#,
    )
    .unwrap();
    // Put ops file outside repo dir so git repo stays clean
    let ops_outer_dir = TempDir::new().unwrap();
    let ops_outer = ops_outer_dir.path().join("ops.json");
    fs::copy(&ops_file, &ops_outer).unwrap();
    fs::remove_file(&ops_file).unwrap();

    let dry = Command::new(kb_bin())
        .env("URSI_HOME", ursi.path())
        .args([
            "--repo",
            repo_path,
            "submit",
            "--author",
            "agent:cli",
            "--rationale",
            "dry run test",
            "--dry-run",
            "--ops-json",
            ops_outer.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert_eq!(dry.status.code(), Some(0));
    let dry_stdout = String::from_utf8_lossy(&dry.stdout);
    assert!(dry_stdout.contains("status: dry_run"));
    assert!(dry_stdout.contains("$c1 -> 1"));
    assert!(!tmp.path().join(".git").exists());

    // 5. Real kb submit (auto-initializes repo if needed) -> exit 0
    let commit = Command::new(kb_bin())
        .env("URSI_HOME", ursi.path())
        .args([
            "--repo",
            repo_path,
            "submit",
            "--author",
            "agent:cli",
            "--rationale",
            "real commit",
            "--ops-json",
            ops_outer.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert_eq!(commit.status.code(), Some(0));
    let commit_stdout = String::from_utf8_lossy(&commit.stdout);
    assert!(commit_stdout.contains("status: committed"));
    assert!(!commit_stdout.contains("\x1b["));

    // 6. kb search & kb show -> exit 0, plain text, no ANSI or box drawing
    let search = Command::new(kb_bin())
        .env("URSI_HOME", ursi.path())
        .args(["--repo", repo_path, "search", "CLIToken", "--limit", "5"])
        .output()
        .unwrap();
    assert_eq!(search.status.code(), Some(0));
    let search_out = String::from_utf8_lossy(&search.stdout);
    assert!(search_out.contains("CLI测试卡"));
    assert!(!search_out.contains("\x1b["));
    assert!(!search_out.contains('┌'));

    let show = Command::new(kb_bin())
        .env("URSI_HOME", ursi.path())
        .args(["--repo", repo_path, "show", "1"])
        .output()
        .unwrap();
    assert_eq!(show.status.code(), Some(0));
    let show_out = String::from_utf8_lossy(&show.stdout);
    assert!(show_out.contains("id: 1"));
    assert!(show_out.contains("CLI测试卡"));

    // 7. Submit with broken ref via stdin `-` -> exit 1 (validation error)
    let mut child = Command::new(kb_bin())
        .env("URSI_HOME", ursi.path())
        .args([
            "--repo",
            repo_path,
            "submit",
            "--author",
            "agent:cli",
            "--rationale",
            "broken ref",
            "-",
        ])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    {
        use std::io::Write;
        let stdin = child.stdin.as_mut().unwrap();
        stdin
            .write_all(
                r#"[{"op":"create_card","card":{"title":"断链卡","refs":["999"],"body":"short"}}]"#.as_bytes(),
            )
            .unwrap();
    }
    let bad_out = child.wait_with_output().unwrap();
    assert_eq!(bad_out.status.code(), Some(1));
    let bad_err = String::from_utf8_lossy(&bad_out.stderr);
    assert!(bad_err.contains("E_VALIDATION_FAILED"));

    // 8. Dual-channel equivalence: kb-engine directly sees card 1 written by kb-cli
    let engine = create_kb_engine(KbEngineOptions::new(path_to_file_uri(tmp.path()).unwrap())).unwrap();
    let detail = engine.get_card("1").unwrap();
    assert_eq!(detail.card.title, "CLI测试卡");
}
