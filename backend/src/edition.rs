//! 版本类型（community = 社区版 / enterprise = 企业版）：由仓库根目录的
//! LICENSE 在编译期决定——AGPL 为社区版，其它一律企业版。LICENSE 全文用
//! include_str! 嵌进二进制，运行时不依赖磁盘上的文件；构建上下文漏拷
//! LICENSE 会直接编译失败（与 CHANGELOG 同样的约束，见 Dockerfile）。
//! 这里只给机器可读的标识，展示名由前端按界面语言决定。

/// 仓库根目录 LICENSE 全文（编译期嵌入）
const LICENSE: &str = include_str!("../../LICENSE");

/// AGPL 标题（全大写）——只认文件开头这一行：AGPL 正文本身以它起始，
/// 商用许可里引用 "Affero" 的条款不会误命中
const AGPL_TITLE: &str = "GNU AFFERO GENERAL PUBLIC LICENSE";

fn edition_of(license: &str) -> &'static str {
    if license.trim_start().starts_with(AGPL_TITLE) {
        "community"
    } else {
        "enterprise"
    }
}

/// `"community"` 或 `"enterprise"`
pub fn edition() -> &'static str {
    edition_of(LICENSE)
}

#[cfg(test)]
mod tests {
    use super::*;

    const AGPL_HEAD: &str = "                    GNU AFFERO GENERAL PUBLIC LICENSE\n                       Version 3, 19 November 2007\n";

    #[test]
    fn agpl_is_community_everything_else_enterprise() {
        assert_eq!(edition_of(AGPL_HEAD), "community");
        assert_eq!(edition_of(AGPL_HEAD.trim_start()), "community");
        assert_eq!(edition_of("Proprietary. All rights reserved."), "enterprise");
        // 商用许可正文里提到 AGPL 标题不算 AGPL
        assert_eq!(
            edition_of("Commercial License.\nInstead of the GNU AFFERO GENERAL PUBLIC LICENSE, ..."),
            "enterprise"
        );
        assert_eq!(edition_of(""), "enterprise");
    }

    #[test]
    fn this_repo_is_community_edition() {
        assert_eq!(edition(), "community");
    }
}
