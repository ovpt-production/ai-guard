// SPDX-License-Identifier: Apache-2.0
//! Headless Unleash GuardPort v1.1 runner linked directly against the pinned
//! GitHub `unleash-guard-adapter` and `unleash-action-broker` crates.
//!
//! Reads TLS/mTLS/Bearer/HMAC credentials strictly from read-only mounted files
//! (never argv/env) and exercises the real `HttpGuardAdapter` (`GuardPort`)
//! inside a hardened persistent or ephemeral container managed by `ai-guard`.

#![forbid(unsafe_code)]

use std::ffi::OsStr;
use std::fs;
use std::io::Write as _;
#[cfg(unix)]
use std::os::fd::OwnedFd;
#[cfg(unix)]
use std::os::unix::ffi::OsStrExt as _;
use std::path::{Component, Path, PathBuf};
use std::process::ExitCode;
use std::time::Duration;

use clap::{Args, Parser, Subcommand};
use secrecy::SecretString;
use serde_json::json;
use unleash_action_broker::{
    ExecutorKind, GUARD_PORT_PROTOCOL_VERSION, GuardDecisionRef, GuardEvaluateRequest,
    GuardMappingProfile, GuardPort as _, GuardSubjectActionRequest, NegotiateCapabilitiesRequest,
};
use unleash_domain::ActionId;
use unleash_guard_adapter::{
    APPROVAL_V1_PROFILE_ID, CONTRACT_VERSION_V1_1, GuardAdapterConfig, HttpGuardAdapter,
};
use uuid::Uuid;

fn approval_v1_profile() -> GuardMappingProfile {
    GuardMappingProfile::Qualified {
        profile_id: APPROVAL_V1_PROFILE_ID.to_owned(),
        version: 1,
        supported_obligations: std::collections::BTreeSet::new(),
        supports_remote_approval: true,
    }
}

#[derive(Debug, Parser)]
#[command(
    name = "unleash-guard-runner",
    version,
    about = "Unleash GuardPort v1.1 headless runner using unleash-guard-adapter"
)]
struct Cli {
    #[command(flatten)]
    conn: GuardConnectionArgs,
    #[command(subcommand)]
    cmd: Command,
}

#[derive(Debug, Args)]
struct GuardConnectionArgs {
    /// GuardPort HTTPS endpoint (e.g. https://gateway:8443).
    #[arg(long)]
    endpoint: String,
    /// Directory containing read-only `ca.crt`, `client.pem` (cert+key), `runner.token`, `hmac.key`.
    #[arg(long, default_value = "/run/guard-creds")]
    creds_dir: PathBuf,
    /// Require strict mTLS client certificate.
    #[arg(long, default_value_t = true)]
    require_mtls: bool,
    /// Request timeout in milliseconds.
    #[arg(long, default_value_t = 4000)]
    timeout_ms: u64,
    /// Enable opt-in `unleash.guard_mapping.approval_v1` profile.
    #[arg(long, default_value_t = true)]
    approval_v1: bool,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Probe `GET /v1/health` and `GET /v1/capabilities` (negotiating v1.1).
    Probe,
    /// Evaluate a `GuardEvaluateRequest` JSON file via `HttpGuardAdapter::evaluate_action`.
    /// If `--write-workspace-file` is set and the decision is `Allow`, atomically writes the
    /// requested state inside `/workspace` to prove persistent container state.
    Evaluate {
        #[arg(long)]
        request_file: PathBuf,
        #[arg(long)]
        write_workspace_file: Option<PathBuf>,
        #[arg(long)]
        write_content: Option<String>,
    },
    /// Fetch and verify a signed audit reference (`GET /v1/audit/{ref}`).
    Audit {
        #[arg(long)]
        action_id: Uuid,
        #[arg(long)]
        decision_ref: String,
    },
    /// Submit a live revocation (`POST /v1/revocations`) through `HttpGuardAdapter::revoke_subject`.
    Revoke {
        #[arg(long)]
        request_file: PathBuf,
    },
    /// Attempt a direct outbound HTTPS request (used as an Egress Control negative oracle).
    EgressProbe {
        #[arg(long)]
        url: String,
    },
}

fn read_trimmed_secret(path: &Path) -> Result<SecretString, String> {
    let raw =
        fs::read_to_string(path).map_err(|e| format!("failed to read {}: {e}", path.display()))?;
    let trimmed = raw.trim().to_owned();
    if trimmed.is_empty() {
        return Err(format!("empty secret file {}", path.display()));
    }
    Ok(SecretString::from(trimmed))
}

fn build_adapter(conn: &GuardConnectionArgs) -> Result<HttpGuardAdapter, String> {
    let ca_pem = fs::read(conn.creds_dir.join("ca.crt"))
        .map_err(|e| format!("failed to read ca.crt: {e}"))?;
    let bearer = read_trimmed_secret(&conn.creds_dir.join("runner.token"))?;
    let hmac = read_trimmed_secret(&conn.creds_dir.join("hmac.key"))?;

    let mut builder = GuardAdapterConfig::builder(&conn.endpoint)
        .require_mtls(conn.require_mtls)
        .preferred_contract_version(CONTRACT_VERSION_V1_1)
        .allow_approval_v1(conn.approval_v1)
        .mapping_profile(if conn.approval_v1 {
            approval_v1_profile()
        } else {
            GuardMappingProfile::NoneAccepted
        })
        .timeout(Duration::from_millis(conn.timeout_ms))
        .bearer_token(bearer)
        .hmac_key(hmac)
        .tls_root_certs_pem(ca_pem);

    if conn.require_mtls {
        let client_pem = fs::read(conn.creds_dir.join("client.pem"))
            .map_err(|e| format!("failed to read client.pem: {e}"))?;
        builder = builder.client_identity_pem(client_pem);
    }

    let cfg = builder
        .build()
        .map_err(|e| format!("invalid GuardAdapterConfig: {e}"))?;
    HttpGuardAdapter::new(cfg).map_err(|e| format!("HttpGuardAdapter::new failed: {e}"))
}

async fn negotiate(
    adapter: &HttpGuardAdapter,
    approval_v1: bool,
) -> Result<serde_json::Value, String> {
    let caps = adapter
        .negotiate_capabilities(NegotiateCapabilitiesRequest {
            supported_protocol_versions: vec![GUARD_PORT_PROTOCOL_VERSION.to_owned()],
            requested_mapping_profile: if approval_v1 {
                approval_v1_profile()
            } else {
                GuardMappingProfile::NoneAccepted
            },
            requested_executor: ExecutorKind::Unleash,
        })
        .await
        .map_err(|e| format!("negotiate_capabilities failed: {e}"))?;
    serde_json::to_value(&caps).map_err(|e| e.to_string())
}

#[tokio::main]
async fn main() -> ExitCode {
    let cli = Cli::parse();
    match run(cli).await {
        Ok(val) => {
            println!("{}", serde_json::to_string_pretty(&val).unwrap_or_default());
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("{}", json!({ "error": err }));
            ExitCode::FAILURE
        }
    }
}

async fn run(cli: Cli) -> Result<serde_json::Value, String> {
    if let Command::EgressProbe { url } = cli.cmd {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(3))
            .build()
            .map_err(|e| e.to_string())?;
        return match client.get(&url).send().await {
            Ok(resp) => Ok(json!({
                "reachable": true,
                "status": resp.status().as_u16()
            })),
            Err(err) => Ok(json!({
                "reachable": false,
                "blocked_error": err.to_string()
            })),
        };
    }

    let adapter = build_adapter(&cli.conn)?;
    let caps = negotiate(&adapter, cli.conn.approval_v1).await?;

    match cli.cmd {
        Command::Probe => {
            let health = adapter
                .check_health()
                .await
                .map_err(|e| format!("check_health failed: {e}"))?;
            Ok(json!({
                "active_eval_contract": adapter.active_eval_contract_version(),
                "health": health,
                "capabilities": caps,
            }))
        }
        Command::Evaluate {
            request_file,
            write_workspace_file,
            write_content,
        } => {
            let raw = fs::read_to_string(&request_file)
                .map_err(|e| format!("read {}: {e}", request_file.display()))?;
            let req: GuardEvaluateRequest =
                serde_json::from_str(&raw).map_err(|e| format!("parse request: {e}"))?;
            let eval_id_str = req.evaluation_id.to_string();
            let resp = adapter
                .evaluate_action(&req)
                .await
                .map_err(|e| format!("evaluate_action failed: {e}"))?;
            let audit_ref = adapter.latest_audit_ref_for_evaluation(&eval_id_str);
            let resp_val = serde_json::to_value(&resp).map_err(|e| e.to_string())?;
            let is_allow = resp_val
                .get("decision")
                .and_then(|d| d.as_str())
                .is_some_and(|d| d.eq_ignore_ascii_case("allow"));

            let mut workspace_written = false;
            if is_allow && let (Some(target), Some(content)) = (write_workspace_file, write_content)
            {
                write_safe_workspace_file(Path::new("/workspace"), &target, content.as_bytes())?;
                workspace_written = true;
            }
            Ok(json!({
                "active_eval_contract": adapter.active_eval_contract_version(),
                "response": resp_val,
                "audit_ref": audit_ref,
                "workspace_written": workspace_written,
            }))
        }
        Command::Audit {
            action_id,
            decision_ref,
        } => {
            let dref = GuardDecisionRef::new(decision_ref)
                .map_err(|e| format!("invalid decision_ref: {e}"))?;
            let audit = adapter
                .read_audit_reference(ActionId::from_uuid(action_id), Some(&dref))
                .await
                .map_err(|e| format!("read_audit_reference failed: {e}"))?;
            serde_json::to_value(&audit).map_err(|e| e.to_string())
        }
        Command::Revoke { request_file } => {
            let raw = fs::read_to_string(&request_file)
                .map_err(|e| format!("read {}: {e}", request_file.display()))?;
            let req: GuardSubjectActionRequest =
                serde_json::from_str(&raw).map_err(|e| format!("parse revocation: {e}"))?;
            let receipt = adapter
                .revoke_subject(&req)
                .await
                .map_err(|e| format!("revoke_subject failed: {e}"))?;
            serde_json::to_value(&receipt).map_err(|e| e.to_string())
        }
        Command::EgressProbe { .. } => unreachable!(),
    }
}

/// Validate `target` lexically against `workspace_root` and split it into
/// `(parent_dir_components, file_name)`, rejecting relative paths, parent traversal (`..`),
/// Windows prefixes, sibling prefixes (`/workspace2/...`), empty filenames, and embedded
/// path separators or NUL bytes.
fn parse_workspace_relative_components<'a>(
    workspace_root: &Path,
    target: &'a Path,
) -> Result<(Vec<&'a OsStr>, &'a OsStr), String> {
    if !target.is_absolute() {
        return Err("write_workspace_file must be an absolute path under /workspace".into());
    }
    for comp in target.components() {
        match comp {
            Component::ParentDir | Component::Prefix(_) => {
                return Err(
                    "write_workspace_file must not contain parent traversal (`..`) or path prefixes"
                        .into(),
                );
            }
            Component::RootDir | Component::CurDir | Component::Normal(_) => {}
        }
    }
    let rel = target
        .strip_prefix(workspace_root)
        .map_err(|_| "write_workspace_file must reside under /workspace".to_owned())?;
    let mut normal_parts = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(part) => {
                validate_single_component(part)?;
                normal_parts.push(part);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("write_workspace_file contains forbidden path component".into());
            }
        }
    }
    let (file_name, dir_parts) = normal_parts
        .split_last()
        .ok_or_else(|| "write_workspace_file must name a file inside /workspace".to_owned())?;
    Ok((dir_parts.to_vec(), *file_name))
}

fn validate_single_component(part: &OsStr) -> Result<(), String> {
    if part.is_empty() {
        return Err("write_workspace_file contains empty path component".into());
    }
    #[cfg(unix)]
    {
        let raw = part.as_bytes();
        if raw.contains(&b'/') || raw.contains(&0) || raw == b"." || raw == b".." {
            return Err("write_workspace_file contains forbidden path component".into());
        }
    }
    Ok(())
}

/// Open and anchor each parent directory component beneath `workspace_root` using
/// `openat(O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)` (and `mkdirat` for missing
/// intermediate directories), preventing CWE-367 symlink TOCTOU redirection.
#[cfg(unix)]
fn open_anchored_parent_dir(
    workspace_root: &Path,
    dir_parts: &[&OsStr],
) -> Result<OwnedFd, String> {
    use rustix::fs::{Mode, OFlags, mkdirat, open, openat};
    use rustix::io::Errno;

    let dir_flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let mut current_fd = open(workspace_root, dir_flags, Mode::empty())
        .map_err(|e| format!("open anchored workspace root failed: {e}"))?;

    let mkdir_mode =
        Mode::RUSR | Mode::WUSR | Mode::XUSR | Mode::RGRP | Mode::XGRP | Mode::ROTH | Mode::XOTH;

    for dir_part in dir_parts {
        let mut opened = None;
        for attempt in 0..2 {
            match openat(&current_fd, *dir_part, dir_flags, Mode::empty()) {
                Ok(child_fd) => {
                    opened = Some(child_fd);
                    break;
                }
                Err(Errno::NOENT) if attempt == 0 => {
                    match mkdirat(&current_fd, *dir_part, mkdir_mode) {
                        Ok(()) | Err(Errno::EXIST) => continue,
                        Err(e) => {
                            return Err(format!("create workspace subdir failed: {e}"));
                        }
                    }
                }
                Err(Errno::LOOP) => {
                    return Err("write_workspace_file refuses symlinked parent directory".into());
                }
                Err(Errno::NOTDIR) => {
                    return Err("write_workspace_file parent component is not a directory".into());
                }
                Err(e) => {
                    return Err(format!("open workspace subdir failed: {e}"));
                }
            }
        }
        current_fd = opened.ok_or_else(|| {
            "open workspace subdir failed after concurrent directory race".to_owned()
        })?;
    }

    Ok(current_fd)
}

/// Fail-closed check ensuring `file_name` inside `parent_fd` is absent or a regular file
/// (never a symlink, directory, FIFO, socket, or device).
#[cfg(unix)]
fn ensure_leaf_not_symlink_or_special(
    parent_fd: &OwnedFd,
    file_name: &OsStr,
) -> Result<(), String> {
    use rustix::fs::{AtFlags, FileType, statat};
    use rustix::io::Errno;

    match statat(parent_fd, file_name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(st) => match FileType::from_raw_mode(st.st_mode) {
            FileType::RegularFile => Ok(()),
            FileType::Symlink => Err("write_workspace_file refuses symlink target".into()),
            FileType::Directory => Err("write_workspace_file refuses directory target".into()),
            _ => Err("write_workspace_file refuses non-regular file target".into()),
        },
        Err(Errno::NOENT) => Ok(()),
        Err(e) => Err(format!("inspect workspace target failed: {e}")),
    }
}

/// Atomically write `content` to `file_name` inside an already-anchored `parent_fd` via a
/// unique temporary file (`O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC`) + `sync_all` + `renameat`.
/// POSIX `renameat` never follows a destination symlink, and `ensure_leaf_not_symlink_or_special`
/// rejects existing symlink/directory/special leaves fail-closed without touching their targets.
#[cfg(unix)]
fn write_atomic_in_anchored_dir(
    parent_fd: &OwnedFd,
    file_name: &OsStr,
    content: &[u8],
) -> Result<(), String> {
    use rustix::fs::{AtFlags, Mode, OFlags, fsync, openat, renameat, unlinkat};

    ensure_leaf_not_symlink_or_special(parent_fd, file_name)?;

    let tmp_name = format!(".aig-ugr-tmp-{}.tmp", Uuid::new_v4().simple());
    let tmp_flags =
        OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let tmp_fd = openat(parent_fd, &tmp_name, tmp_flags, Mode::RUSR | Mode::WUSR)
        .map_err(|e| format!("create temporary workspace file failed: {e}"))?;

    let write_res = {
        let mut tmp_file = fs::File::from(tmp_fd);
        tmp_file
            .write_all(content)
            .and_then(|()| tmp_file.sync_all())
    };
    if let Err(e) = write_res {
        let _ = unlinkat(parent_fd, &tmp_name, AtFlags::empty());
        return Err(format!("write temporary workspace file failed: {e}"));
    }

    if let Err(e) = ensure_leaf_not_symlink_or_special(parent_fd, file_name) {
        let _ = unlinkat(parent_fd, &tmp_name, AtFlags::empty());
        return Err(e);
    }

    if let Err(e) = renameat(parent_fd, &tmp_name, parent_fd, file_name) {
        let _ = unlinkat(parent_fd, &tmp_name, AtFlags::empty());
        return Err(format!("atomic rename workspace file failed: {e}"));
    }

    let _ = fsync(parent_fd);
    Ok(())
}

/// Atomically write `content` to `target` strictly inside `workspace_root` using
/// descriptor-anchored (`openat` `O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC`) traversal and
/// temp-file (`O_CREAT | O_EXCL | O_NOFOLLOW`) + `renameat` publication, eliminating CWE-367
/// symlink TOCTOU and non-atomic truncation windows while preserving `#![forbid(unsafe_code)]`.
#[cfg(unix)]
fn write_safe_workspace_file(
    workspace_root: &Path,
    target: &Path,
    content: &[u8],
) -> Result<(), String> {
    let (dir_parts, file_name) = parse_workspace_relative_components(workspace_root, target)?;
    let parent_fd = open_anchored_parent_dir(workspace_root, &dir_parts)?;
    write_atomic_in_anchored_dir(&parent_fd, file_name, content)
}

#[cfg(not(unix))]
fn write_safe_workspace_file(
    _workspace_root: &Path,
    _target: &Path,
    _content: &[u8],
) -> Result<(), String> {
    Err("write_workspace_file requires a Unix platform with openat/O_NOFOLLOW support".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_write_is_atomic_descriptor_anchored_and_rejects_traversal_and_symlinks() {
        let base = std::env::temp_dir().join(format!("ugr-path-test-{}", Uuid::new_v4()));
        let ws = base.join("workspace");
        let outside = base.join("outside");
        fs::create_dir_all(&ws).unwrap();
        fs::create_dir_all(&outside).unwrap();

        // 1. Valid nested file under workspace succeeds atomically and leaves no temp files.
        let ok_target = ws.join("sub/dir/state.txt");
        write_safe_workspace_file(&ws, &ok_target, b"generation-1").unwrap();
        assert_eq!(fs::read(&ok_target).unwrap(), b"generation-1");

        // Atomic overwrite replaces regular file cleanly.
        write_safe_workspace_file(&ws, &ok_target, b"generation-2").unwrap();
        assert_eq!(fs::read(&ok_target).unwrap(), b"generation-2");
        let parent_entries: Vec<String> = fs::read_dir(ws.join("sub/dir"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(parent_entries, vec!["state.txt".to_owned()]);

        // 2. Lexical parent traversal (`..`) rejected fail-closed.
        let trav = ws.join("..").join("outside").join("pwn.txt");
        assert!(write_safe_workspace_file(&ws, &trav, b"evil").is_err());
        assert!(!outside.join("pwn.txt").exists());

        let deep_trav = ws
            .join("sub")
            .join("..")
            .join("..")
            .join("outside")
            .join("pwn.txt");
        assert!(write_safe_workspace_file(&ws, &deep_trav, b"evil").is_err());
        assert!(!outside.join("pwn.txt").exists());

        // 3. Relative path rejected fail-closed.
        assert!(write_safe_workspace_file(&ws, Path::new("relative.txt"), b"evil").is_err());

        // 4. Sibling prefix (`/workspace2/...`) rejected fail-closed.
        let sibling_dir = base.join("workspace2");
        fs::create_dir_all(&sibling_dir).unwrap();
        let sibling = sibling_dir.join("pwn.txt");
        assert!(write_safe_workspace_file(&ws, &sibling, b"evil").is_err());
        assert!(!sibling.exists());

        // 5. Exact workspace root and existing directory target rejected fail-closed.
        assert!(write_safe_workspace_file(&ws, &ws, b"evil").is_err());
        assert!(write_safe_workspace_file(&ws, &ws.join("sub/dir"), b"evil").is_err());

        // 6. Symlink leaf, symlink parent, swapped parent, and anchored mid-flight swap.
        #[cfg(unix)]
        {
            // (a) Symlinked directory escaping workspace rejected without creating outside file.
            std::os::unix::fs::symlink(&outside, ws.join("escape_link")).unwrap();
            let via_link = ws.join("escape_link").join("pwn.txt");
            assert!(write_safe_workspace_file(&ws, &via_link, b"evil").is_err());
            assert!(!outside.join("pwn.txt").exists());

            // (b) Leaf symlink pointing to outside file rejected WITHOUT modifying target!
            let out_file = outside.join("target.txt");
            fs::write(&out_file, b"secret-untouched").unwrap();
            let leaf_link = ws.join("file_link.txt");
            std::os::unix::fs::symlink(&out_file, &leaf_link).unwrap();
            assert!(write_safe_workspace_file(&ws, &leaf_link, b"overwrite-attempt").is_err());
            assert_eq!(
                fs::read(&out_file).unwrap(),
                b"secret-untouched",
                "leaf symlink target must NEVER be modified"
            );
            assert!(
                fs::symlink_metadata(&leaf_link)
                    .unwrap()
                    .file_type()
                    .is_symlink(),
                "leaf symlink must not be silently replaced"
            );

            // (c) Previously valid parent directory replaced with a symlink to outside -> rejected!
            let swap_parent = ws.join("swap_parent");
            let swap_target = swap_parent.join("report.txt");
            write_safe_workspace_file(&ws, &swap_target, b"initial").unwrap();
            fs::remove_dir_all(&swap_parent).unwrap();
            std::os::unix::fs::symlink(&outside, &swap_parent).unwrap();
            assert!(
                write_safe_workspace_file(&ws, &swap_target, b"redirected").is_err(),
                "parent replaced with symlink must fail closed with ELOOP"
            );
            assert!(
                !outside.join("report.txt").exists(),
                "swapped parent symlink target dir must NEVER be written"
            );

            // (d) Mid-flight parent swap AFTER dirfd anchor is acquired: writes stay pinned to
            // the original real directory inode and NEVER redirect into the attacker's symlink.
            let race_parent = ws.join("race_parent");
            fs::create_dir_all(&race_parent).unwrap();
            let anchored_fd = open_anchored_parent_dir(&ws, &[OsStr::new("race_parent")]).unwrap();
            let displaced = base.join("displaced_real_parent");
            fs::rename(&race_parent, &displaced).unwrap();
            std::os::unix::fs::symlink(&outside, &race_parent).unwrap();

            write_atomic_in_anchored_dir(&anchored_fd, OsStr::new("anchored.txt"), b"safe-data")
                .unwrap();
            assert!(
                !outside.join("anchored.txt").exists(),
                "mid-flight parent symlink swap must NEVER redirect anchored dirfd write"
            );
            assert_eq!(
                fs::read(displaced.join("anchored.txt")).unwrap(),
                b"safe-data"
            );

            // (e) Symlinked workspace root itself rejected fail-closed.
            let ws_symlink = base.join("ws_link");
            std::os::unix::fs::symlink(&outside, &ws_symlink).unwrap();
            assert!(
                write_safe_workspace_file(&ws_symlink, &ws_symlink.join("pwn.txt"), b"evil")
                    .is_err()
            );
            assert!(!outside.join("pwn.txt").exists());
        }

        let _ = fs::remove_dir_all(&base);
    }
}
