//! GET /api/version —— 版本号与版本类型（community / enterprise）。
//!
//! 不在匿名公开路径里：正常登录态放行；此外还认 `[changelog].password` 作为
//! `Authorization: Bearer`（与 /api/changelog 同一道密码门），运维脚本不必持有
//! 登录凭据。密码留空 = 匿名放行，与 /api/changelog 的空密码语义一致。
//! 判定由 auth::auth_middleware 调用下面的 password_gate。
use axum::{
    http::{header, HeaderMap},
    Json,
};
use std::{net::SocketAddr, sync::OnceLock};

use super::changelog::{passwords_match, FailureLimiter};

pub async fn version_info() -> Json<serde_json::Value> {
    // 与侧边栏同源：内嵌 dist/version.json
    let version = crate::static_files::embedded_version();
    Json(serde_json::json!({
        "edition": crate::edition::edition(),
        "version": if version.is_empty() { "unknown" } else { &version },
    }))
}

/// 密码通道自己的计数器，不与 /api/changelog 共用：这里未命中的 Bearer 可能是
/// plain 模式自己的 sk-/时效 token（随后由正常认证放行），计进更新日志那个
/// 计数器会把合法脚本所在的 IP 锁在 /api/changelog 外。
fn password_limiter() -> &'static FailureLimiter {
    static LIMITER: OnceLock<FailureLimiter> = OnceLock::new();
    LIMITER.get_or_init(FailureLimiter::default)
}

/// `/api/version` 是否凭 changelog 密码放行：
/// - 密码留空：放行（匿名）
/// - Bearer 与密码恒时比对命中：放行，并清零该 IP 的失败计数
/// - 其余：不放行，交给正常登录态认证。未命中既不拒绝也不延时，只按 IP 计
///   失败；窗口内失败过多（同 /api/changelog 的 5 次 / 15 分钟）就关掉该 IP
///   的密码通道——否则爆破 /api/changelog 的同一道密码会多出一个无限速出口。
pub(crate) fn password_gate(expected: &str, headers: &HeaderMap, ip: Option<SocketAddr>) -> bool {
    gate_with(password_limiter(), expected, headers, ip)
}

fn gate_with(
    limiter: &FailureLimiter,
    expected: &str,
    headers: &HeaderMap,
    ip: Option<SocketAddr>,
) -> bool {
    if expected.is_empty() {
        return true;
    }
    let key = ip.map(|a| a.ip().to_string()).unwrap_or_else(|| "unknown".to_string());
    if limiter.is_throttled(&key) {
        return false;
    }
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "));
    match bearer {
        Some(token) if passwords_match(token, expected) => {
            limiter.clear(&key);
            true
        }
        Some(_) => {
            limiter.record_failure(&key);
            false
        }
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::changelog::CHANGELOG_MAX_FAILURES;
    use axum::http::HeaderValue;
    use std::net::{IpAddr, Ipv4Addr};

    fn ip(last: u8) -> Option<SocketAddr> {
        Some(SocketAddr::new(IpAddr::V4(Ipv4Addr::new(127, 0, 0, last)), 0))
    }

    fn key_of(addr: Option<SocketAddr>) -> String {
        addr.unwrap().ip().to_string()
    }

    fn bearer(token: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
        );
        h
    }

    #[test]
    fn empty_password_means_anonymous_access() {
        let l = FailureLimiter::default();
        assert!(gate_with(&l, "", &HeaderMap::new(), ip(1)));
        assert!(gate_with(&l, "", &bearer("whatever"), ip(1)));
    }

    #[test]
    fn matching_bearer_passes_and_clears_failures() {
        let l = FailureLimiter::default();
        for _ in 0..CHANGELOG_MAX_FAILURES - 1 {
            l.record_failure(&key_of(ip(2)));
        }
        assert!(gate_with(&l, "secret", &bearer("secret"), ip(2)));
        for _ in 0..CHANGELOG_MAX_FAILURES - 1 {
            l.record_failure(&key_of(ip(2)));
        }
        assert!(!l.is_throttled(&key_of(ip(2))), "命中密码后计数应清零");
    }

    #[test]
    fn wrong_bearer_counts_failure_then_closes_password_channel() {
        let l = FailureLimiter::default();
        assert!(!gate_with(&l, "secret", &bearer("guess"), ip(3)));
        // scheme 写错不算 Bearer 命中，同样计失败
        assert!(!gate_with(&l, "secret", &bearer("Bearer secret"), ip(3)));
        assert!(!gate_with(&l, "secret", &bearer(""), ip(3)));
        assert!(!l.is_throttled(&key_of(ip(3))));
        // 再错两次到 5 次，密码通道关闭
        assert!(!gate_with(&l, "secret", &bearer("guess"), ip(3)));
        assert!(!gate_with(&l, "secret", &bearer("guess"), ip(3)));
        assert!(l.is_throttled(&key_of(ip(3))));
        // 限次后密码通道关闭：正确密码也不放行，但只影响这个 IP
        assert!(!gate_with(&l, "secret", &bearer("secret"), ip(3)));
        assert!(gate_with(&l, "secret", &bearer("secret"), ip(5)));
    }

    #[test]
    fn missing_bearer_does_not_count() {
        let l = FailureLimiter::default();
        let mut basic = HeaderMap::new();
        basic.insert(header::AUTHORIZATION, HeaderValue::from_static("Basic abc"));
        for _ in 0..CHANGELOG_MAX_FAILURES + 1 {
            assert!(!gate_with(&l, "secret", &HeaderMap::new(), ip(4)));
            assert!(!gate_with(&l, "secret", &basic, ip(4)));
        }
        assert!(!l.is_throttled(&key_of(ip(4))));
    }

    #[tokio::test]
    async fn reports_edition_and_version() {
        let Json(v) = version_info().await;
        assert!(matches!(v["edition"].as_str(), Some("community") | Some("enterprise")));
        assert!(v["version"].is_string());
        assert!(!v["version"].as_str().unwrap().is_empty());
    }
}
