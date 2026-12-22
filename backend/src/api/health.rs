use axum::Json;

/// 纯探活信号。版本号刻意不在这里：本端点匿名可达，实例版本走需认证的
/// `/api/version` 查询，不给匿名扫描留指纹。
pub async fn health_check() -> Json<serde_json::Value> {
    Json(serde_json::json!({ "status": "ok" }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn health_is_status_only() {
        let Json(v) = health_check().await;
        assert_eq!(v, serde_json::json!({ "status": "ok" }));
    }
}
