use axum::{
    Json,
    extract::{Path, Query, State},
    http::StatusCode,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use crate::AppState;
use crate::auth::is_debug_mode;
use crate::db::SessionRecord;
use crate::runtime::{
    RemoteKillVerdict, local_process_cmdline_contains, parse_remote_kill_output, remote_kill_pid_script,
    terminate_local_pid_and_wait,
};

/// Helper to check debug mode from headers
fn is_debug_mode_from_headers(state: &AppState, headers: &axum::http::HeaderMap) -> bool {
    is_debug_mode(state, headers)
}

/// Get the current log file path
fn get_current_log_path() -> Option<PathBuf> {
    let log_dir = dirs::home_dir()?.join(".milletcode").join("logs");

    // Find the most recent agent-console.YYYY-MM-DD file
    let mut entries: Vec<_> = fs::read_dir(&log_dir)
        .ok()?
        .filter_map(|e| e.ok())
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("agent-console.")
        })
        .filter_map(|e| {
            let metadata = e.metadata().ok()?;
            let modified = metadata.modified().ok()?;
            Some((e.path(), modified))
        })
        .collect();

    entries.sort_by(|a, b| b.1.cmp(&a.1));
    entries.first().map(|(p, _)| p.clone())
}

/// Get current log file info
pub async fn get_log_info(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
) -> Json<serde_json::Value> {
    if !is_debug_mode_from_headers(&state, &headers) {
        return Json(serde_json::json!({ "error": "debug mode only" }));
    }

    match get_current_log_path() {
        Some(path) => {
            let metadata = fs::metadata(&path).ok();
            let size = metadata.as_ref().map(|m| m.len()).unwrap_or(0);
            let modified = metadata
                .as_ref()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);

            Json(serde_json::json!({
                "path": path.to_string_lossy(),
                "size": size,
                "modified": modified,
                "exists": true,
            }))
        }
        None => {
            Json(serde_json::json!({
                "exists": false,
                "error": "No log file found",
            }))
        }
    }
}

/// Read log file content (tail)
#[derive(Deserialize)]
pub struct LogTailQuery {
    pub lines: Option<usize>,
}

pub async fn get_log_tail(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Query(query): Query<LogTailQuery>,
) -> Json<serde_json::Value> {
    if !is_debug_mode_from_headers(&state, &headers) {
        return Json(serde_json::json!({ "error": "debug mode only" }));
    }

    let lines = query.lines.unwrap_or(100);

    let log_path = match get_current_log_path() {
        Some(p) => p,
        None => {
            return Json(serde_json::json!({
                "error": "No log file found",
                "lines": [],
            }));
        }
    };

    match fs::read_to_string(&log_path) {
        Ok(content) => {
            let all_lines: Vec<&str> = content.lines().collect();
            let total = all_lines.len();
            let start = total.saturating_sub(lines);
            let tail_lines = &all_lines[start..];

            Json(serde_json::json!({
                "path": log_path.to_string_lossy(),
                "total_lines": total,
                "lines": tail_lines,
                "offset": start,
            }))
        }
        Err(e) => {
            Json(serde_json::json!({
                "error": format!("Failed to read log: {}", e),
                "lines": [],
            }))
        }
    }
}

#[derive(Serialize)]
pub struct AgentProcess {
    pub pid: String,
    /// claude 的 `--session-id` / `--resume` 值；其他 agent 为空串
    pub session_uuid: String,
    /// "local" or the remote hostname the process was found on
    pub host: String,
    /// Discovery-path keyword (org) the session belongs to, "?" if unattributed
    pub org: String,
    /// Project name (may contain '/'), "?" if unattributed
    pub project: String,
    /// 归属到的 agent 名；未归属时为进程类型（claude / codex / smartcode）
    pub agent: String,
    /// Session env name (last segment of the composite session key)
    pub session: String,
    pub command: String,
    /// 进程类型：claude / codex / smartcode（结束进程时作为命令行核对词）
    pub kind: String,
}

/// Server-side throttle cache for one remote host's `ps` output.
#[derive(Clone)]
pub struct RemotePsCache {
    pub fetched_at: Instant,
    pub raw: String,
    pub error: Option<String>,
}

/// How long a remote host's ps output is served from cache before refreshing.
const REMOTE_PS_TTL: Duration = Duration::from_secs(10);
/// Per-host SSH round trip budget; on timeout the last good cache is kept.
const REMOTE_PS_TIMEOUT: Duration = Duration::from_secs(5);

/// Extract session UUID from --session-id or --resume argument
fn extract_session_uuid(command: &str) -> Option<String> {
    // Try --session-id first, then --resume
    for flag in &["--session-id", "--resume"] {
        if let Some(pos) = command.find(flag) {
            let rest = &command[pos + flag.len()..];
            let rest = rest.trim_start();
            let uuid = rest.split_whitespace().next()?;
            if !uuid.is_empty() {
                return Some(uuid.to_string());
            }
        }
    }
    None
}

/// Look up session by composite key or claude session UUID and return
/// (working_dir, claude_session_id). Returns None if not found.
fn get_session_info(state: &AppState, key: &str) -> Option<(String, String)> {
    let record = state
        .session_manager
        .get_session_by_key(key)
        .ok()
        .flatten()
        .or_else(|| {
            // Callers may pass the claude session UUID instead of the
            // composite key — reverse lookup by claude_session_id.
            state
                .session_manager
                .list_all_sessions()
                .into_iter()
                .find(|item| item.record.claude_session_id.as_deref() == Some(key))
                .map(|item| item.record)
        })?;
    // project_id is in "keyword/name" format — look up to get the actual filesystem path
    let working_dir = record.project_id.as_ref()
        .and_then(|pid| state.project_manager.get_by_id(pid))
        .map(|p| p.path.filesystem_path())?;
    let claude_session_id = record.claude_session_id.unwrap_or_else(|| key.to_string());
    Some((working_dir, claude_session_id))
}

struct RawProcess {
    pid: String,
    command: String,
    kind: &'static str,
}

/// 从 ps 命令行判断 agent 类型。smartcode 先判：它的命令行没有专属 flag，
/// 只有可执行文件名；codex 以 `app-server` 子命令为准（整词匹配，排除 `xxxapp-server`）；
/// claude 沿用 `stream-json`。返回值同时用作远程 kill 脚本的命令行核对词。
fn agent_kind_of(command: &str) -> Option<&'static str> {
    let tokens: Vec<&str> = command.split_whitespace().collect();
    if tokens.iter().any(|t| t.rsplit('/').next() == Some("smartcode")) && tokens.contains(&"console") {
        return Some("smartcode");
    }
    if tokens.contains(&"app-server") && command.contains("codex") {
        return Some("codex");
    }
    if command.contains("stream-json") && command.contains("claude") {
        return Some("claude");
    }
    None
}

/// Parse one `ps auwx` line into a milletcode-managed agent process.
/// Returns None for lines that are not one of the known agents or malformed output.
fn parse_ps_line(line: &str) -> Option<RawProcess> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut parts = trimmed.split_whitespace();
    // ps auwx format: USER PID %CPU %MEM VSZ RSS TT STAT STARTED TIME COMMAND
    let _user = parts.next()?;
    let pid = parts.next()?.to_string();
    let _cpu = parts.next()?;
    let _mem = parts.next()?;
    // skip VSZ, RSS, TT, STAT, STARTED, TIME (6 fields)
    for _ in 0..6 {
        parts.next()?;
    }
    let command = parts.collect::<Vec<_>>().join(" ");
    let kind = agent_kind_of(&command)?;
    Some(RawProcess { pid, command, kind })
}

/// Attribution fields derived from a stored session record.
#[derive(Clone)]
struct Attribution {
    org: String,
    project: String,
    agent: String,
    session: String,
}

fn attribution_of(record: &SessionRecord) -> Attribution {
    let org = record.keyword.clone();
    // project_id is "keyword/name" and the name may contain '/' — strip only
    // the keyword prefix instead of parsing the composite session key.
    let project = record
        .project_id
        .as_ref()
        .and_then(|pid| pid.strip_prefix(&format!("{}/", org)))
        .unwrap_or("?")
        .to_string();
    let session = record.session_id.rsplit('/').next().unwrap_or("?").to_string();
    Attribution {
        org,
        project,
        agent: record.agent_name.clone(),
        session,
    }
}

/// Index claude_session_id (UUID) -> attribution for every stored session.
/// Processes found by ps are attributed by matching the UUID in their
/// --session-id/--resume argument against this index.
fn build_uuid_index(state: &AppState) -> HashMap<String, Attribution> {
    let mut index = HashMap::new();
    for item in state.session_manager.list_all_sessions() {
        let record = &item.record;
        if let Some(uuid) = &record.claude_session_id {
            index.insert(uuid.clone(), attribution_of(&record));
        }
    }
    index
}

/// 只有 claude 的 `--session-id` / `--resume` 是可以归属到会话记录的 UUID；
/// codex / smartcode 的 `--resume` 是文件路径，不参与归属。
fn entry_from_line(
    line: &str,
    host: &str,
    index: &HashMap<String, Attribution>,
) -> Option<AgentProcess> {
    let raw = parse_ps_line(line)?;
    let session_uuid = if raw.kind == "claude" {
        extract_session_uuid(&raw.command).unwrap_or_default()
    } else {
        String::new()
    };
    let attr = index
        .get(&session_uuid)
        .cloned()
        .unwrap_or(Attribution {
            org: "?".to_string(),
            project: "?".to_string(),
            agent: String::new(),
            session: String::new(),
        });
    Some(AgentProcess {
        pid: raw.pid,
        session_uuid,
        host: host.to_string(),
        org: attr.org,
        project: attr.project,
        agent: if attr.agent.is_empty() { raw.kind.to_string() } else { attr.agent },
        session: attr.session,
        command: raw.command,
        kind: raw.kind.to_string(),
    })
}

struct RemoteHost {
    hostname: String,
    ssh_config_path: String,
}

/// Distinct remote (remote_mode=ssh) hosts across all discovery paths.
/// Multiple keywords may share one host — dedupe by hostname.
fn remote_hosts(state: &AppState) -> Vec<RemoteHost> {
    let mut hosts: Vec<RemoteHost> = Vec::new();
    for (_, dp) in state.config_manager.resolve_project_discovery_paths() {
        let (hostname, remote_mode, ssh_config) = (dp.hostname, dp.remote_mode, dp.ssh_config_path);
        if remote_mode != "ssh" || hostname.is_empty() {
            continue;
        }
        if hosts.iter().any(|h| h.hostname == hostname) {
            continue;
        }
        hosts.push(RemoteHost {
            hostname,
            ssh_config_path: ssh_config,
        });
    }
    hosts
}

/// Shared ps filter chain; `extra_exclude` is inserted before the final
/// agent grep (local uses it to hide the console's own process). The final
/// grep is deliberately loose — `parse_ps_line` decides what really counts.
fn ps_filter_chain(extra_exclude: Option<&str>) -> String {
    let mut cmd =
        "ps auwx | grep -v grep | grep -v '\\.claude' | grep -v node_modules".to_string();
    if let Some(extra) = extra_exclude {
        cmd.push_str(&format!(" | grep -v '{}'", extra));
    }
    cmd.push_str(" | grep -E 'claude|codex|smartcode' || true");
    cmd
}

fn run_local_ps() -> String {
    std::process::Command::new("sh")
        .arg("-c")
        .arg(ps_filter_chain(Some("target/debug/agent-console")))
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default()
}

/// Run the same filter chain on a remote host via ssh (shell-out pattern
/// shared with project discovery).
fn run_remote_ps(hostname: &str, ssh_config_path: &str) -> std::io::Result<String> {
    let mut args = crate::projects::discovery::build_ssh_args(hostname, ssh_config_path);
    args.push(ps_filter_chain(None));
    let output = std::process::Command::new("ssh").args(&args).output()?;
    if !output.status.success() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::Other,
            format!(
                "ssh {}: {}",
                hostname,
                String::from_utf8_lossy(&output.stderr).trim()
            ),
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

pub async fn ps(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
) -> Json<serde_json::Value> {
    if !is_debug_mode_from_headers(&state, &headers) {
        return Json(serde_json::json!({ "error": "debug mode only" }));
    }

    let uuid_index = build_uuid_index(&state);
    let mut entries: Vec<AgentProcess> = Vec::new();
    let mut raw_sections: Vec<String> = Vec::new();

    // Local processes: fresh scan on every call.
    let local_raw = run_local_ps();
    let mut local_lines: Vec<&str> = Vec::new();
    for line in local_raw.lines() {
        if let Some(entry) = entry_from_line(line, "local", &uuid_index) {
            local_lines.push(line);
            entries.push(entry);
        }
    }
    raw_sections.push(format!("--- local ---\n{}", local_lines.join("\n")));

    // Remote processes: throttled per host behind a server-side cache so the
    // 5s panel polling doesn't translate into 5s SSH round trips.
    let hosts = remote_hosts(&state);

    let mut to_refresh: Vec<RemoteHost> = Vec::new();
    {
        let cache = state.remote_ps_cache.lock();
        for host in &hosts {
            let fresh = cache
                .get(&host.hostname)
                .is_some_and(|c| c.fetched_at.elapsed() < REMOTE_PS_TTL);
            if !fresh {
                to_refresh.push(RemoteHost {
                    hostname: host.hostname.clone(),
                    ssh_config_path: host.ssh_config_path.clone(),
                });
            }
        }
    }

    if !to_refresh.is_empty() {
        let refreshed = futures::future::join_all(to_refresh.into_iter().map(|host| {
            let state = state.clone();
            async move {
                let hostname = host.hostname.clone();
                let ssh_config = host.ssh_config_path.clone();
                let result = tokio::time::timeout(
                    REMOTE_PS_TIMEOUT,
                    tokio::task::spawn_blocking(move || run_remote_ps(&hostname, &ssh_config)),
                )
                .await;
                let (raw, error) = match result {
                    Ok(Ok(Ok(raw))) => (raw, None),
                    Ok(Ok(Err(e))) => (String::new(), Some(e.to_string())),
                    Ok(Err(e)) => (String::new(), Some(format!("spawn failed: {}", e))),
                    Err(_) => (
                        String::new(),
                        Some(format!("timed out after {}s", REMOTE_PS_TIMEOUT.as_secs())),
                    ),
                };
                let raw = if error.is_some() {
                    // Keep the last good output visible alongside the error marker
                    state
                        .remote_ps_cache
                        .lock()
                        .get(&host.hostname)
                        .map(|c| c.raw.clone())
                        .unwrap_or_default()
                } else {
                    raw
                };
                (host.hostname, RemotePsCache { fetched_at: Instant::now(), raw, error })
            }
        }))
        .await;
        state.remote_ps_cache.lock().extend(refreshed);
    }

    let snapshot: Vec<(String, RemotePsCache)> = state
        .remote_ps_cache
        .lock()
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();

    for (hostname, cached) in snapshot {
        let mut host_lines: Vec<&str> = Vec::new();
        for line in cached.raw.lines() {
            if let Some(entry) = entry_from_line(line, &hostname, &uuid_index) {
                host_lines.push(line);
                entries.push(entry);
            }
        }
        let mut section = format!("--- {} ---\n{}", hostname, host_lines.join("\n"));
        if let Some(err) = &cached.error {
            section.push_str(&format!("\n[error] {}", err));
        }
        raw_sections.push(section);
    }

    Json(serde_json::json!({
        "entries": entries,
        "raw": raw_sections.join("\n\n"),
    }))
}

/// 结束进程：TERM → 等这么久 → KILL
const KILL_GRACE: Duration = Duration::from_secs(3);
/// 远程结束进程的 ssh 往返预算（握手 + KILL_GRACE + 余量）
const REMOTE_KILL_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Deserialize)]
pub struct KillRequest {
    /// "local" 或发现路径里配置过的 ssh 主机
    pub host: String,
    pub pid: u32,
    /// 连同整个进程组一起结束
    #[serde(default)]
    pub group: bool,
    /// 列表项的 `kind`（claude / codex / smartcode）：用来核对 pid 的命令行，pid 被复用时拒杀
    pub agent_tag: Option<String>,
}

#[derive(Serialize)]
pub struct KillResponse {
    pub ok: bool,
    pub detail: String,
}

/// pid 必须大于 1；host 只能是本机（返回 None）或发现路径里配置过的 ssh 主机（返回其配置）
fn validate_kill_target<'a>(
    host: &str,
    pid: u32,
    hosts: &'a [RemoteHost],
) -> Result<Option<&'a RemoteHost>, String> {
    if pid <= 1 {
        return Err(format!("refusing to kill pid {pid}"));
    }
    if host == "local" {
        return Ok(None);
    }
    hosts
        .iter()
        .find(|h| h.hostname == host)
        .map(Some)
        .ok_or_else(|| format!("host {host:?} is not a configured ssh host"))
}

/// 本地拒杀项：后端自身、与后端同组的进程组成员、命令行已不含 agent 标识的 pid（已被复用）
fn local_kill_refusal(pid: u32, group: bool, agent_tag: &str) -> Option<String> {
    if pid == std::process::id() {
        return Some(format!("refusing to kill the console itself (pid {pid})"));
    }
    if group
        && nix::unistd::getpgid(Some(nix::unistd::Pid::from_raw(pid as i32)))
            .is_ok_and(|pgid| pgid == nix::unistd::getpgrp())
    {
        return Some(format!("refusing to kill the console's own process group (pid {pid})"));
    }
    if !agent_tag.is_empty() && !local_process_cmdline_contains(pid, agent_tag) {
        return Some(format!("pid {pid} does not look like a {agent_tag} process (pid reused?)"));
    }
    None
}

fn kill_detail(verdict: RemoteKillVerdict) -> (bool, String) {
    match verdict {
        RemoteKillVerdict::Killed(d) | RemoteKillVerdict::Gone(d) => (true, d),
        RemoteKillVerdict::Stale(d) => (false, format!("pid reused by another process: {d}")),
        RemoteKillVerdict::NoPid(d) => (false, format!("no pid file: {d}")),
        RemoteKillVerdict::NotDone(d) => (false, d),
        RemoteKillVerdict::Unknown => (false, "unrecognized kill script output".to_string()),
    }
}

/// ssh 到远端执行按 pid 回收的脚本（与 ps 列表同一套 ssh 参数）
fn run_remote_kill(hostname: &str, ssh_config_path: &str, pid: u32, agent_tag: &str) -> std::io::Result<String> {
    let mut args = crate::projects::discovery::build_ssh_args(hostname, ssh_config_path);
    args.push(remote_kill_pid_script(pid, agent_tag, false, KILL_GRACE));
    let output = std::process::Command::new("ssh").args(&args).output()?;
    if !output.status.success() {
        return Err(std::io::Error::other(format!(
            "ssh {}: {}",
            hostname,
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

/// 结束一个 agent 进程（调试面板「结束进程」）。仅调试模式可用，否则 403。
/// 每次调用记一条 warn 审计日志：操作者、主机、pid、是否整组、结果。
pub async fn kill_ps(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Json(req): Json<KillRequest>,
) -> (StatusCode, Json<KillResponse>) {
    if !is_debug_mode_from_headers(&state, &headers) {
        return (
            StatusCode::FORBIDDEN,
            Json(KillResponse { ok: false, detail: "debug mode only".to_string() }),
        );
    }
    let operator = headers
        .get("X-Auth-User")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let hosts = remote_hosts(&state);
    let agent_tag = req.agent_tag.clone().unwrap_or_default();

    let (ok, detail) = match validate_kill_target(&req.host, req.pid, &hosts) {
        Err(reason) => (false, reason),
        Ok(None) => match local_kill_refusal(req.pid, req.group, &agent_tag) {
            Some(reason) => (false, reason),
            None if matches!(
                nix::sys::signal::kill(nix::unistd::Pid::from_raw(req.pid as i32), None),
                Err(nix::errno::Errno::ESRCH)
            ) =>
            {
                (true, format!("local pid {} already gone", req.pid))
            }
            None => {
                let gone = terminate_local_pid_and_wait(req.pid, KILL_GRACE, false, req.group).await;
                if gone {
                    (true, format!("local pid {} terminated", req.pid))
                } else {
                    (false, format!("local pid {} still alive after SIGKILL", req.pid))
                }
            }
        },
        Ok(Some(host)) => {
            let hostname = host.hostname.clone();
            let ssh_config = host.ssh_config_path.clone();
            let pid = req.pid;
            let tag = agent_tag.clone();
            let result = tokio::time::timeout(
                REMOTE_KILL_TIMEOUT,
                tokio::task::spawn_blocking(move || run_remote_kill(&hostname, &ssh_config, pid, &tag)),
            )
            .await;
            match result {
                Ok(Ok(Ok(output))) => kill_detail(parse_remote_kill_output(&output)),
                Ok(Ok(Err(e))) => (false, e.to_string()),
                Ok(Err(e)) => (false, format!("kill task failed: {e}")),
                Err(_) => (
                    false,
                    format!("ssh {} timed out after {}s", req.host, REMOTE_KILL_TIMEOUT.as_secs()),
                ),
            }
        }
    };

    tracing::warn!(
        host = %req.host,
        pid = req.pid,
        group = req.group,
        ok,
        detail = %detail,
        operator = %operator,
        "Debug kill: agent process kill requested"
    );
    (StatusCode::OK, Json(KillResponse { ok, detail }))
}

#[derive(Serialize)]
pub struct LogEntry {
    pub project: String,
    pub session_uuid: String,
    pub path: String,
    pub size: u64,
    pub modified: u64,
}

#[derive(Deserialize)]
pub struct LogQuery {
    pub limit: Option<usize>,
    pub offset: Option<usize>,
}

pub async fn list_logs(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
) -> Json<serde_json::Value> {
    if !is_debug_mode_from_headers(&state, &headers) {
        return Json(serde_json::json!({ "error": "debug mode only" }));
    }

    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    let projects_dir = home.join(".claude").join("projects");

    let mut logs: Vec<LogEntry> = Vec::new();

    if let Ok(entries) = fs::read_dir(&projects_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                let project_slug = path.file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("")
                    .to_string();

                // Decode project path from slug: -Users-foo-bar -> /Users/foo/bar
                let project = if project_slug.starts_with('-') {
                    project_slug[1..].replace('-', "/")
                } else {
                    project_slug.replace('-', "/")
                };

                // Find all .jsonl files in this project directory
                if let Ok(files) = fs::read_dir(&path) {
                    for file_entry in files.flatten() {
                        let file_path = file_entry.path();
                        if file_path.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                            let session_uuid = file_path.file_stem()
                                .and_then(|s| s.to_str())
                                .unwrap_or("")
                                .to_string();

                            let metadata = fs::metadata(&file_path).ok();
                            let size = metadata.as_ref().map(|m| m.len()).unwrap_or(0);
                            let modified = metadata
                                .as_ref()
                                .and_then(|m| m.modified().ok())
                                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                                .map(|d| d.as_secs())
                                .unwrap_or(0);

                            logs.push(LogEntry {
                                project: project.clone(),
                                session_uuid,
                                path: file_path.to_string_lossy().to_string(),
                                size,
                                modified,
                            });
                        }
                    }
                }
            }
        }
    }

    // Sort by modified time, newest first
    logs.sort_by(|a, b| b.modified.cmp(&a.modified));

    Json(serde_json::json!({ "logs": logs }))
}

#[derive(Deserialize)]
pub struct SessionLogQuery {
    pub limit: Option<usize>,
    pub offset: Option<usize>,
}

pub async fn read_session_log(
    State(state): State<Arc<AppState>>,
    Path(session_uuid): Path<String>,
    Query(query): Query<SessionLogQuery>,
) -> Json<serde_json::Value> {
    if state.env != "debug" {
        return Json(serde_json::json!({ "error": "debug mode only" }));
    }

    let limit = query.limit.unwrap_or(50);

    // Look up session in in-memory store to get working_dir and claude_session_id
    let (working_dir, claude_session_id) = match get_session_info(&state, &session_uuid) {
        Some(info) => info,
        None => {
            return Json(serde_json::json!({
                "error": format!("session {} not found in store — process may have been destroyed. Please refresh to get latest results.", session_uuid),
                "messages": [],
                "has_more": false,
            }));
        }
    };

    // Construct JSONL path: ~/.claude/projects/<slug>/<claude_session_id>.jsonl
    // slug = working_dir with '/' replaced by '-'
    let slug = working_dir.replace('/', "-");
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    let path_buf = home.join(".claude").join("projects").join(&slug).join(format!("{}.jsonl", claude_session_id));

    if !path_buf.exists() {
        return Json(serde_json::json!({
            "error": format!("log file not found at {}", path_buf.display()),
            "messages": [],
            "has_more": false,
        }));
    }

    // Read raw JSONL lines directly (don't go through read_session_history
    // which re-derives the path and gets the slug decoding wrong)
    match fs::read_to_string(&path_buf) {
        Ok(content) => {
            let mut entries: Vec<serde_json::Value> = Vec::new();

            for line in content.lines() {
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }
                match serde_json::from_str::<serde_json::Value>(line) {
                    Ok(v) => entries.push(v),
                    Err(_) => continue,
                }
            }

            let total = entries.len();
            // Read last N entries (tail behavior)
            let start = total.saturating_sub(limit);
            let end = total;
            let has_more = start > 0;

            let page: Vec<serde_json::Value> = if start < total {
                entries[start..end].to_vec()
            } else {
                Vec::new()
            };

            Json(serde_json::json!({
                "messages": page,
                "has_more": has_more,
                "total": total,
                "session_uuid": session_uuid,
                "project": working_dir,
                "path": path_buf.to_string_lossy(),
            }))
        }
        Err(e) => {
            Json(serde_json::json!({
                "error": format!("failed to read log: {}", e),
                "messages": [],
                "has_more": false,
            }))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ps_line(command: &str) -> String {
        // USER PID %CPU %MEM VSZ RSS TT STAT STARTED TIME COMMAND
        format!("user 12345 0.1 0.2 123456 6789 ?? S 10:00AM 0:01 {}", command)
    }

    fn record(
        uuid: Option<&str>,
        project_id: Option<&str>,
        keyword: &str,
        agent_name: &str,
        session_id: &str,
    ) -> SessionRecord {
        SessionRecord {
            session_id: session_id.to_string(),
            claude_session_id: uuid.map(|s| s.to_string()),
            project_id: project_id.map(|s| s.to_string()),
            keyword: keyword.to_string(),
            agent_id: "claude".to_string(),
            agent_name: agent_name.to_string(),
            status: "running".to_string(),
            prompt: String::new(),
            created_at: chrono::DateTime::parse_from_rfc3339("2026-01-01T00:00:00Z")
                .unwrap()
                .with_timezone(&chrono::Utc),
            create_time: 0,
            update_time: 0,
            pid: Some(1),
            pid_started_at: None,
            idle_notify_enabled: false,
            model: None,
            last_error: None,
        }
    }

    #[test]
    fn parse_ps_line_extracts_pid_and_command() {
        let line = ps_line("/usr/local/bin/claude --session-id abc --input-format stream-json");
        let raw = parse_ps_line(&line).unwrap();
        assert_eq!(raw.pid, "12345");
        assert!(raw.command.contains("--session-id abc"));
    }

    #[test]
    fn parse_ps_line_keeps_only_known_agents() {
        // claude 必须带 stream-json（排除 `vim claude.md` 这类命令行）
        assert!(parse_ps_line(&ps_line("claude --session-id abc")).is_none());
        assert!(parse_ps_line(&ps_line("vim claude.md")).is_none());
        let claude = parse_ps_line(&ps_line("/usr/local/bin/claude --session-id abc --input-format stream-json")).unwrap();
        assert_eq!(claude.kind, "claude");

        // codex 以整词 app-server 为准
        let codex = parse_ps_line(&ps_line("codex app-server --enable default_mode_request_user_input")).unwrap();
        assert_eq!(codex.kind, "codex");
        assert!(parse_ps_line(&ps_line("node myapp-server --port 8080")).is_none());

        // smartcode 只能靠可执行文件名：npm 安装时 argv[0] 是 node
        let smart = parse_ps_line(&ps_line(
            "node /Users/x/.nvm/versions/node/v22/bin/smartcode console --resume /tmp/s.jsonl --permission-mode workspace-write",
        ))
        .unwrap();
        assert_eq!(smart.kind, "smartcode");
        assert!(parse_ps_line(&ps_line("/opt/smartcode/bin/smartcode serve")).is_none());

        // 项目路径里带 claude 字样的 smartcode 不能误判成 claude
        let tricky = parse_ps_line(&ps_line(
            "/opt/smartcode/bin/smartcode console --resume /Users/x/claude-tools/s.jsonl --permission-mode workspace-write",
        ))
        .unwrap();
        assert_eq!(tricky.kind, "smartcode");
    }

    #[test]
    fn parse_ps_line_rejects_malformed() {
        assert!(parse_ps_line("").is_none());
        assert!(parse_ps_line("only a few words").is_none());
    }

    #[test]
    fn extract_session_uuid_prefers_session_id_then_resume() {
        assert_eq!(
            extract_session_uuid("claude --session-id 111-222 --input-format stream-json")
                .as_deref(),
            Some("111-222")
        );
        assert_eq!(
            extract_session_uuid("claude --resume 333-444").as_deref(),
            Some("333-444")
        );
        assert_eq!(extract_session_uuid("claude --input-format stream-json"), None);
    }

    #[test]
    fn attribution_handles_project_name_with_slash() {
        let r = record(
            Some("uuid-1"),
            Some("WebApps/group/sub"),
            "WebApps",
            "claude",
            "WebApps/group/sub/claude/env1",
        );
        let a = attribution_of(&r);
        assert_eq!(a.org, "WebApps");
        assert_eq!(a.project, "group/sub");
        assert_eq!(a.agent, "claude");
        assert_eq!(a.session, "env1");
    }

    #[test]
    fn attribution_falls_back_to_unknown() {
        let r = record(None, None, "WebApps", "claude", "WebApps/demo/claude/env1");
        let a = attribution_of(&r);
        assert_eq!(a.org, "WebApps");
        assert_eq!(a.project, "?");
        assert_eq!(a.session, "env1");
    }

    #[test]
    fn entry_from_line_uses_index_and_marks_unknown() {
        let mut index = HashMap::new();
        index.insert(
            "uuid-1".to_string(),
            attribution_of(&record(
                Some("uuid-1"),
                Some("WebApps/demo"),
                "WebApps",
                "claude",
                "WebApps/demo/claude/env1",
            )),
        );

        let known = ps_line("claude --session-id uuid-1 --input-format stream-json");
        let e = entry_from_line(&known, "remote1", &index).unwrap();
        assert_eq!(e.host, "remote1");
        assert_eq!(e.org, "WebApps");
        assert_eq!(e.project, "demo");
        assert_eq!(e.session, "env1");

        let orphan = ps_line("claude --session-id uuid-9 --input-format stream-json");
        let e = entry_from_line(&orphan, "local", &index).unwrap();
        assert_eq!(e.org, "?");
        assert_eq!(e.project, "?");
        assert_eq!(e.kind, "claude");

        // 非 claude 进程没有 UUID 可归属，但仍要列出来（结束进程靠 pid）
        let codex = ps_line("codex app-server --enable default_mode_request_user_input");
        let e = entry_from_line(&codex, "remote1", &index).unwrap();
        assert_eq!(e.session_uuid, "");
        assert_eq!(e.org, "?");
        assert_eq!(e.agent, "codex");
        assert_eq!(e.kind, "codex");
    }

    #[test]
    fn validate_kill_target_accepts_local_and_configured_hosts_only() {
        let hosts = vec![RemoteHost {
            hostname: "m4-02".to_string(),
            ssh_config_path: String::new(),
        }];
        assert!(matches!(validate_kill_target("local", 100, &hosts), Ok(None)));
        assert!(matches!(validate_kill_target("m4-02", 100, &hosts), Ok(Some(_))));
        assert!(validate_kill_target("unknown-host", 100, &hosts).is_err());
        assert!(validate_kill_target("local", 0, &hosts).is_err());
        assert!(validate_kill_target("local", 1, &hosts).is_err());
        // 空 host 不等于 local
        assert!(validate_kill_target("", 100, &hosts).is_err());
    }

    #[test]
    fn remote_ps_cache_ttl_boundary() {
        let fresh = RemotePsCache {
            fetched_at: Instant::now(),
            raw: String::new(),
            error: None,
        };
        assert!(fresh.fetched_at.elapsed() < REMOTE_PS_TTL);

        let stale = RemotePsCache {
            fetched_at: Instant::now() - REMOTE_PS_TTL - Duration::from_secs(1),
            raw: String::new(),
            error: None,
        };
        assert!(stale.fetched_at.elapsed() >= REMOTE_PS_TTL);
    }

    #[test]
    fn ps_filter_chain_includes_extra_exclude_only_for_local() {
        let local = ps_filter_chain(Some("target/debug/agent-console"));
        assert!(local.contains("grep -v 'target/debug/agent-console'"));
        let remote = ps_filter_chain(None);
        assert!(!remote.contains("agent-console"));
        assert!(remote.ends_with("grep -E 'claude|codex|smartcode' || true"));
    }

    #[test]
    fn local_kill_refusal_protects_console_and_rejects_reused_pid() {
        let own = std::process::id();
        assert!(local_kill_refusal(own, false, "claude").is_some());

        // 普通子进程（与本测试进程同组）
        let mut child = std::process::Command::new("/bin/sleep").arg("30").spawn().unwrap();
        let pid = child.id();
        std::thread::sleep(Duration::from_millis(100));
        // 命令行不含 agent 标识 → 视为 pid 已被复用，拒杀
        assert!(local_kill_refusal(pid, false, "claude").is_some());
        assert!(local_kill_refusal(pid, false, "sleep").is_none());
        // 不带标识时跳过命令行核对
        assert!(local_kill_refusal(pid, false, "").is_none());
        // 整组模式会波及后端自己所在的组 → 拒杀
        assert!(local_kill_refusal(pid, true, "sleep").is_some());
        let _ = child.kill();
        let _ = child.wait();
    }
}
