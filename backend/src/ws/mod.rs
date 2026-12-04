use axum::{
    extract::{
        ws::{WebSocket, Message, WebSocketUpgrade},
        Path, State,
    },
    http::HeaderMap,
    response::IntoResponse,
};
use futures::{SinkExt, StreamExt};
use serde::Deserialize;
use std::collections::HashSet;
use std::sync::Arc;
use tracing;

use crate::AppState;
use crate::agents::types::{ApprovalResponse, SessionId};

/// Path key: "org/project/agent-id" (e.g. "smartcode/git-kanban/claude")
#[derive(Debug, Clone, Hash, Eq, PartialEq)]
pub struct ProjectKey(pub String);

impl ProjectKey {
    pub fn new(org: &str, project: &str, agent_id: &str) -> Self {
        Self(format!("{}/{}/{}", org, project, agent_id))
    }
}

impl std::fmt::Display for ProjectKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ClientMessage {
    SendMessage { session_id: String, content: String },
    Approve {
        session_id: String,
        decision: String,
        comment: Option<String>,
        #[serde(default)]
        request_id: Option<String>,
    },
    StopSession { session_id: String },
    InterruptSession { session_id: String },
    RestoreSession { session_id: String },
    DeleteSession { session_id: String },
    SubscribeSession { session_id: String },
    UnsubscribeSession { session_id: String },
    AnswerQuestion {
        session_id: String,
        /// Legacy field, kept so old clients still deserialize; the control
        /// protocol correlates by request_id, not tool_use_id.
        #[serde(default)]
        tool_use_id: String,
        /// Legacy single-answer form; superseded by `answers`.
        #[serde(default)]
        answer: String,
        #[serde(default)]
        request_id: Option<String>,
        /// Full mapping: question text -> chosen option label
        #[serde(default)]
        answers: Option<std::collections::HashMap<String, String>>,
    },
}

#[derive(serde::Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ServerMessage {
    Output {
        session_id: String,
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        raw: Option<serde_json::Value>,
    },
    ApprovalRequest {
        session_id: String,
        prompt: String,
        options: Vec<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tool_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        session_key: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        project_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        agent_name: Option<String>,
    },
    SessionStatus { session_id: String, status: String },
    SessionRestarted { session_id: String },
    SessionComplete { session_id: String, exit_code: i32 },
    /// End-of-turn marker (CLI result line). Broadcast to every connection
    /// like approvals: the "reply finished" notification targets sessions the
    /// user is NOT watching, which by definition have no subscription here.
    TurnComplete {
        session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        session_key: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        project_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        agent_name: Option<String>,
    },
    Error { session_id: String, message: String },
    UserQuestion {
        session_id: String,
        tool_use_id: String,
        request_id: String,
        questions: Vec<crate::agents::types::UserQuestionItem>,
        #[serde(skip_serializing_if = "Option::is_none")]
        session_key: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        project_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        agent_name: Option<String>,
    },
    ApprovalResolved { session_id: String },
    GlobalNotification {
        level: String,
        message: String,
    },
    /// smartcode 热切换配置已生效（api_key 永不回传）；None = 该项未变化
    ConfigChanged {
        session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        provider: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        base_url: Option<String>,
    },
    /// 同时运行的会话数已达上限（max_total_sessions）：用户发消息 / 点启动被拒。
    /// 不走 `error` 帧——那会把会话状态翻成 error，而会话其实只是没被拉起。
    SessionLimit {
        session_id: String,
        message: String,
        running: usize,
        max: usize,
    },
}

/// New per-project WS handler: /ws/{org}/{project}/{agent_id}
pub async fn ws_handler(
    ws: WebSocketUpgrade,
    Path((org, project, agent_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let project_key = ProjectKey::new(&org, &project, &agent_id);

    // Remember where the user browses from — the idle notifier composes
    // session URLs from this origin (production domains are dynamic).
    if let Some(origin) = headers
        .get(axum::http::header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let origin = origin.trim_end_matches('/').to_string();
        state.session_manager.remember_ws_origin(&project_key.0, origin);
    }

    // 连接数只用于侧边栏在线统计，不再做准入（max_total_sessions 现在限的是
    // 同时运行的会话数，见 SessionManager::check_session_capacity）。
    *state.ws_registry.lock().entry(project_key.clone()).or_insert(0) += 1;
    let registry = state.ws_registry.clone();

    ws.on_upgrade(move |socket| async move {
        tracing::info!(key = %project_key, "WS: new connection");
        handle_ws(socket, state, project_key.clone()).await;
        let mut registry = registry.lock();
        if let Some(count) = registry.get_mut(&project_key) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                registry.remove(&project_key);
            }
        }
    })
}

/// Check whether a composite key belongs to this connection's project+agent_id scope.
/// Pure string comparison — no DB lookups needed.
fn session_in_scope(composite_key: &str, project_key: &ProjectKey) -> bool {
    let k: Vec<&str> = composite_key.split('/').collect();
    let p: Vec<&str> = project_key.0.split('/').collect();
    // composite_key: org/project/agent-name/session-name
    // project_key: org/project/agent-type
    k.len() >= 3 && p.len() >= 3 && k[0] == p[0] && k[1] == p[1] && k[2] == p[2]
}

/// 「同时运行的会话数已达上限」的提示帧；其它错误返回 None（调用方照旧写日志）。
fn session_limit_frame(session_id: &SessionId, err: &anyhow::Error) -> Option<ServerMessage> {
    let limit = err.downcast_ref::<crate::agents::SessionLimitError>()?;
    Some(ServerMessage::SessionLimit {
        session_id: session_id.0.clone(),
        message: crate::sanitize::sanitize_public_error(&limit.to_string()),
        running: limit.running,
        max: limit.max,
    })
}

/// Whether an Output event carries the CLI's end-of-turn result line.
/// Borrow-only: this guard runs on every output event, high-frequency.
fn is_result_line(raw: &Option<serde_json::Value>) -> bool {
    raw.as_ref()
        .and_then(|r| r.get("type"))
        .and_then(|t| t.as_str())
        == Some("result")
}

/// Broadcast form of an event: messages that must reach EVERY connection
/// regardless of subscription (message-panel badge, browser notifications for
/// sessions the user is not watching). None = session-scoped only.
fn broadcast_form(event: &crate::agents::AgentEvent, state: &AppState) -> Option<ServerMessage> {
    use crate::agents::AgentEvent;
    let display_names = |sid: &str| -> (Option<String>, Option<String>, Option<String>) {
        match state.session_manager.get_session(&SessionId(sid.to_string())) {
            Some(info) => {
                let pname = info.project_path.as_ref()
                    .and_then(|pid| state.project_manager.get(pid))
                    .map(|p| p.name.clone());
                (Some(sid.to_string()), pname, Some(info.agent_name.clone()))
            }
            None => (None, None, None),
        }
    };
    match event {
        AgentEvent::GlobalNotification { level, message, .. } => {
            Some(ServerMessage::GlobalNotification { level: level.clone(), message: message.clone() })
        }
        AgentEvent::ApprovalRequest { session_id, prompt, options, request_id, tool_name, .. } => {
            let (sk, pn, an) = display_names(&session_id.0);
            Some(ServerMessage::ApprovalRequest {
                session_id: session_id.0.clone(), prompt: prompt.clone(), options: options.clone(),
                request_id: request_id.clone(), tool_name: tool_name.clone(),
                session_key: sk, project_name: pn, agent_name: an,
            })
        }
        AgentEvent::UserQuestion { session_id, tool_use_id, request_id, questions, .. } => {
            let (sk, pn, an) = display_names(&session_id.0);
            Some(ServerMessage::UserQuestion {
                session_id: session_id.0.clone(), tool_use_id: tool_use_id.clone(),
                request_id: request_id.clone(), questions: questions.clone(),
                session_key: sk, project_name: pn, agent_name: an,
            })
        }
        AgentEvent::ApprovalResolved { session_id, .. } => {
            Some(ServerMessage::ApprovalResolved { session_id: session_id.0.clone() })
        }
        AgentEvent::Output { session_id, raw, .. } if is_result_line(raw) => {
            let (sk, pn, an) = display_names(&session_id.0);
            Some(ServerMessage::TurnComplete {
                session_id: session_id.0.clone(), session_key: sk, project_name: pn, agent_name: an,
            })
        }
        _ => None,
    }
}

/// Broadcast-only WS endpoint: /ws/global. Serves pages that are not viewing
/// any session (settings, approvals) — they still need the broadcast-class
/// events for badges and browser notifications. No subscriptions, no session
/// output, exempt from the per-project connection registry.
pub async fn global_ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| async move {
        handle_global_ws(socket, state).await;
    })
}

async fn handle_global_ws(socket: WebSocket, state: Arc<AppState>) {
    let (mut tx, mut rx) = socket.split();
    let mut event_rx = state.event_bus.subscribe();
    loop {
        tokio::select! {
            result = event_rx.recv() => {
                match result {
                    Ok(event) => {
                        if let Some(server_msg) = broadcast_form(&event, &state) {
                            if let Ok(json) = serde_json::to_string(&server_msg) {
                                if tx.send(Message::Text(json.into())).await.is_err() { break; }
                            }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                        tracing::warn!(key = "global", "WebSocket client lagged, dropped {} events", n);
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            // Drain client frames (pings); anything else or a close ends the loop.
            result = rx.next() => {
                match result {
                    Some(Ok(_)) => {}
                    _ => break,
                }
            }
        }
    }
}

async fn handle_ws(socket: WebSocket, state: Arc<AppState>, project_key: ProjectKey) {
    use std::sync::atomic::Ordering;
    let (mut tx, mut rx) = socket.split();
    let mut subscribed: HashSet<String> = HashSet::new();
    let mut event_rx = state.event_bus.subscribe();

    // Enforce max_subscriptions_per_project
    let max_per_project = state.config_manager.config().project.sessions.max_subscriptions_per_project();

    loop {
        tokio::select! {
            result = event_rx.recv() => {
                match result {
                    Ok(event) => {
                        // Broadcast-class events (approvals, questions, turn-end
                        // markers, global notifications) go to every connection
                        // regardless of subscription: the message-panel badge and
                        // browser notifications must track all sessions.
                        if let Some(server_msg) = broadcast_form(&event, &state) {
                            if let Ok(json) = serde_json::to_string(&server_msg) {
                                if tx.send(Message::Text(json.into())).await.is_err() { break; }
                            }
                        }
                        // Session-scoped forwarding below. ApprovalResolved and the
                        // other broadcast-class variants are already covered above;
                        // their absence here is what prevents double delivery.
                        let sid = match event.session_id() {
                            Some(s) => s.0.clone(),
                            None => continue,
                        };
                        // Only forward if this session is in our project scope AND subscribed
                        if !session_in_scope(&sid, &project_key) {
                            tracing::debug!(
                                event_sid = %sid,
                                key = %project_key,
                                "WS: event dropped - session not in scope"
                            );
                            continue;
                        }
                        let is_subscribed = subscribed.contains(&sid);
                        if !is_subscribed {
                            tracing::debug!(
                                event_sid = %sid,
                                subscribed_count = subscribed.len(),
                                "WS: event dropped - session not subscribed"
                            );
                            continue;
                        }
                        match event {
                            crate::agents::AgentEvent::Output { content, raw, .. } => {
                                tracing::info!(session = %sid, content_len = content.len(), "WS: forwarding output to client");
                                let server_msg = ServerMessage::Output { session_id: sid.clone(), text: content.clone(), raw: raw.clone() };
                                if let Ok(json) = serde_json::to_string(&server_msg) {
                                    if tx.send(Message::Text(json.into())).await.is_err() { break; }
                                }
                            }
                            crate::agents::AgentEvent::SessionComplete { exit_code, .. } => {
                                let server_msg = ServerMessage::SessionComplete { session_id: sid.clone(), exit_code };
                                if let Ok(json) = serde_json::to_string(&server_msg) {
                                    if tx.send(Message::Text(json.into())).await.is_err() { break; }
                                }
                            }
                            crate::agents::AgentEvent::SessionStatus { status, .. } => {
                                let status_str = serde_json::to_value(&status)
                                    .ok()
                                    .and_then(|v| v.as_str().map(|s| s.to_string()))
                                    .unwrap_or_else(|| format!("{:?}", status));
                                if status_str == "restarting" {
                                    let _ = tx.send(Message::Text(
                                        serde_json::to_string(&ServerMessage::SessionRestarted { session_id: sid.clone() }).unwrap_or_default().into()
                                    )).await;
                                }
                                let server_msg = ServerMessage::SessionStatus { session_id: sid.clone(), status: status_str };
                                if let Ok(json) = serde_json::to_string(&server_msg) {
                                    if tx.send(Message::Text(json.into())).await.is_err() { break; }
                                }
                            }
                            crate::agents::AgentEvent::Error { message, .. } => {
                                // 错误文案保密改写：适配器各自 emit 的 Error 都汇聚到这里，
                                // 在转发出口统一抹掉 ssh/22 字样
                                let server_msg = ServerMessage::Error { session_id: sid.clone(), message: crate::sanitize::sanitize_public_error(&message) };
                                if let Ok(json) = serde_json::to_string(&server_msg) {
                                    if tx.send(Message::Text(json.into())).await.is_err() { break; }
                                }
                            }
                            crate::agents::AgentEvent::ConfigChanged { model, provider, base_url, .. } => {
                                let server_msg = ServerMessage::ConfigChanged {
                                    session_id: sid.clone(),
                                    model: model.clone(),
                                    provider: provider.clone(),
                                    base_url: base_url.clone(),
                                };
                                if let Ok(json) = serde_json::to_string(&server_msg) {
                                    if tx.send(Message::Text(json.into())).await.is_err() { break; }
                                }
                            }
                            _ => {}
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                        tracing::warn!(key = %project_key, "WebSocket client lagged, dropped {} events", n);
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        break;
                    }
                }
            }
            msg = rx.next() => {
                match msg {
                    Some(Ok(Message::Text(text))) => {
                        if let Ok(client_msg) = serde_json::from_str::<ClientMessage>(&text) {
                            match client_msg {
                                ClientMessage::SendMessage { session_id, content } => {
                                    let sid = SessionId(session_id.clone());
                                    tracing::info!(
                                        session = %sid,
                                        content_preview = content.chars().take(120).collect::<String>(),
                                        "WS: user message received"
                                    );
                                    if let Err(e) = state.session_manager.send_message(&sid, &content).await {
                                        if let Some(frame) = session_limit_frame(&sid, &e) {
                                            let _ = tx.send(Message::Text(serde_json::to_string(&frame).unwrap_or_default().into())).await;
                                        } else {
                                            tracing::error!(session = %sid, "Failed to send message: {}", e);
                                        }
                                    }
                                }
                                ClientMessage::Approve { session_id, decision, ref comment, request_id } => {
                                    let sid = SessionId(session_id.clone());
                                    tracing::info!(
                                        session = %sid,
                                        decision = %decision,
                                        request_id = ?request_id,
                                        comment = ?comment,
                                        "WS: approval decision received"
                                    );
                                    let response = ApprovalResponse { selected: decision, comment: comment.clone() };
                                    if let Err(e) = state.session_manager.handle_approval(&sid, request_id.as_deref(), response).await {
                                        tracing::error!(session = %sid, "Failed to handle approval: {}", e);
                                    }
                                }
                                ClientMessage::StopSession { session_id } => {
                                    let sid = SessionId(session_id.clone());
                                    tracing::info!(session = %sid, "WS: stop session requested");
                                    if let Err(e) = state.session_manager.stop_session(&sid, false).await {
                                        tracing::error!(session = %sid, "Failed to stop session: {}", e);
                                    }
                                }
                                ClientMessage::InterruptSession { session_id } => {
                                    let sid = SessionId(session_id.clone());
                                    tracing::info!(session = %sid, "WS: interrupt session requested");
                                    if let Err(e) = state.session_manager.interrupt_session(&sid).await {
                                        tracing::error!(session = %sid, "Failed to interrupt session: {}", e);
                                    }
                                }
                                ClientMessage::RestoreSession { session_id } => {
                                    let sid = SessionId(session_id.clone());
                                    tracing::info!(session = %sid, "WS: restore session requested");
                                    if let Err(e) = state.session_manager.restore_session(&sid).await {
                                        if let Some(frame) = session_limit_frame(&sid, &e) {
                                            let _ = tx.send(Message::Text(serde_json::to_string(&frame).unwrap_or_default().into())).await;
                                        } else {
                                            tracing::error!(session = %sid, "Failed to restore session: {}", e);
                                        }
                                    }
                                }
                                ClientMessage::DeleteSession { session_id } => {
                                    let sid = SessionId(session_id.clone());
                                    tracing::info!(session = %sid, "WS: full delete requested");
                                    if let Err(e) = state.session_manager.full_delete_session(&sid.0).await {
                                        tracing::error!(session = %sid, "Failed to full delete session: {}", e);
                                    }
                                }
                                ClientMessage::SubscribeSession { session_id: composite_key } => {
                                    // Enforce per-project subscription limit
                                    if let Some(max) = max_per_project {
                                        if !subscribed.contains(&composite_key) && subscribed.len() >= max {
                                            tracing::warn!(
                                                key = %project_key,
                                                composite_key = %composite_key,
                                                max = max,
                                                "WS: subscribe rejected, max subscriptions reached"
                                            );
                                            continue;
                                        }
                                    }
                                    tracing::info!(
                                        key = %project_key,
                                        composite_key = %composite_key,
                                        "WS: subscribe"
                                    );
                                    if subscribed.insert(composite_key) {
                                        state.ws_subscription_count.fetch_add(1, Ordering::Relaxed);
                                    }
                                }
                                ClientMessage::AnswerQuestion { session_id, request_id, answers, .. } => {
                                    let sid = SessionId(session_id.clone());
                                    match (request_id, answers) {
                                        (Some(request_id), Some(answers)) => {
                                            tracing::info!(
                                                session = %sid,
                                                request_id = %request_id,
                                                answers = answers.len(),
                                                "WS: question answer received"
                                            );
                                            if let Err(e) = state.session_manager.answer_question(&sid, &request_id, &answers).await {
                                                tracing::error!(session = %sid, "Failed to answer question: {}", e);
                                            }
                                        }
                                        _ => {
                                            tracing::warn!(
                                                session = %sid,
                                                "WS: answer_question missing request_id/answers — ignored (control protocol required)"
                                            );
                                        }
                                    }
                                }
                                ClientMessage::UnsubscribeSession { session_id: composite_key } => {
                                    tracing::info!(key = %project_key, composite_key = %composite_key, "WS: unsubscribe");
                                    if subscribed.remove(&composite_key) {
                                        state.ws_subscription_count.fetch_sub(1, Ordering::Relaxed);
                                    }
                                }
                            }
                        }
                    }
                    _ => break,
                }
            }
        }
    }

    tracing::debug!(key = %project_key, "WebSocket connection closed");
}

#[cfg(test)]
mod tests {
    use super::*;

    // 原集成测试（tests/ws_integration_test.rs，引用了不存在的 lib target，
    // 从未编译通过）迁移而来：覆盖 ProjectKey 的构造/展示/判等。
    #[test]
    fn project_key_joins_with_slash() {
        let key = ProjectKey::new("smartcode", "git-kanban", "claude-code");
        assert_eq!(key.0, "smartcode/git-kanban/claude-code");
    }

    #[test]
    fn project_key_display() {
        let key = ProjectKey::new("org", "project", "agent");
        assert_eq!(format!("{}", key), "org/project/agent");
    }

    #[test]
    fn project_key_equality() {
        let key1 = ProjectKey::new("org", "project", "agent");
        let key2 = ProjectKey::new("org", "project", "agent");
        let key3 = ProjectKey::new("org", "project", "different-agent");
        assert_eq!(key1, key2);
        assert_ne!(key1, key3);
    }

    #[test]
    fn session_limit_frame_only_for_limit_errors() {
        let sid = SessionId("org/proj/claude/default".to_string());
        let limit: anyhow::Error = crate::agents::SessionLimitError { running: 2, max: 2 }.into();
        let json = serde_json::to_string(&session_limit_frame(&sid, &limit).unwrap()).unwrap();
        assert!(json.contains("\"type\":\"session_limit\""), "{json}");
        assert!(json.contains("\"running\":2"), "{json}");
        assert!(json.contains("\"max\":2"), "{json}");
        assert!(json.contains("2/2"), "{json}");

        let other: anyhow::Error = anyhow::anyhow!("boom").into();
        assert!(session_limit_frame(&sid, &other).is_none());
    }
}
