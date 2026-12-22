//! 应用类型目录：每种应用类型需要哪种项目目录、名称规则、可选的二级框架。
//!
//! 配置校验、新建项目接口、模板生成共用这一份事实；前端 `homeCatalog.ts`
//! 是它的镜像，改规则时两边一起改。

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

/// 项目目录的类型。一个目录可以同时是多种类型的 home。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HomeKind {
    Mobile,
    Desktop,
    Game,
    Math,
}

impl HomeKind {
    pub const ALL: [HomeKind; 4] = [
        HomeKind::Mobile,
        HomeKind::Desktop,
        HomeKind::Game,
        HomeKind::Math,
    ];

    /// 配置文件 / API JSON 里的平铺键名
    pub fn config_key(self) -> &'static str {
        match self {
            HomeKind::Mobile => "is_mobile_home",
            HomeKind::Desktop => "is_desktop_home",
            HomeKind::Game => "is_game_home",
            HomeKind::Math => "is_math_home",
        }
    }
}

/// 目录类型标记。以 `#[serde(flatten)]` 挂在 DiscoveryPath / Project 上，
/// JSON 与配置文件里保持四个平铺的 `is_*_home` 布尔，老配置缺省为 false。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HomeFlags {
    #[serde(default)]
    pub is_mobile_home: bool,
    #[serde(default)]
    pub is_desktop_home: bool,
    #[serde(default)]
    pub is_game_home: bool,
    #[serde(default)]
    pub is_math_home: bool,
}

impl HomeFlags {
    pub fn allows(self, kind: HomeKind) -> bool {
        match kind {
            HomeKind::Mobile => self.is_mobile_home,
            HomeKind::Desktop => self.is_desktop_home,
            HomeKind::Game => self.is_game_home,
            HomeKind::Math => self.is_math_home,
        }
    }

    /// 已启用的类型，固定顺序 mobile → desktop → game → math（角标按此顺序并排显示）
    pub fn kinds(self) -> Vec<HomeKind> {
        HomeKind::ALL
            .into_iter()
            .filter(|k| self.allows(*k))
            .collect()
    }

    /// 是否提供「free」类型：桌面 / 游戏 / 数学任一即可，多个合并为一个
    pub fn has_free(self) -> bool {
        self.allows(HomeKind::Desktop) || self.allows(HomeKind::Game) || self.allows(HomeKind::Math)
    }
}

/// (值, 显示名)。值是配置、API、skill 参数里用的标识。
pub type NamedValue = (&'static str, &'static str);

/// 全部应用类型。
pub const APP_TYPES: &[NamedValue] = &[
    ("web", "Web"),
    ("devops", "DevOps"),
    ("harmonyos", "HarmonyOS"),
    ("ios", "iOS"),
    ("android", "Android"),
    ("macos", "macOS"),
    ("cross-platform", "Cross-platform"),
    ("godot", "Godot"),
    ("unity", "Unity"),
    ("unreal", "Unreal"),
    ("katex", "KaTeX"),
    ("mathjax", "MathJax"),
    ("mathjs", "mathjs"),
    ("free", "Free"),
];

pub fn is_known_app_type(app_type: &str) -> bool {
    APP_TYPES.iter().any(|(v, _)| *v == app_type)
}

pub fn display_name(app_type: &str) -> &'static str {
    APP_TYPES
        .iter()
        .find(|(v, _)| *v == app_type)
        .map(|(_, d)| *d)
        .unwrap_or("Unknown")
}

pub fn is_free(app_type: &str) -> bool {
    app_type == "free"
}

/// 该类型必须建在哪种目录下；None = 任意目录。free 的归属是「桌面 / 游戏 /
/// 数学任一」，由 `HomeFlags::has_free` 单独判断。
pub fn required_home_kind(app_type: &str) -> Option<HomeKind> {
    match app_type {
        "harmonyos" | "ios" | "android" => Some(HomeKind::Mobile),
        "macos" | "cross-platform" => Some(HomeKind::Desktop),
        "godot" | "unity" | "unreal" => Some(HomeKind::Game),
        "katex" | "mathjax" | "mathjs" => Some(HomeKind::Math),
        _ => None,
    }
}

/// 该类型能选的二级框架；None = 不接受 framework 参数。
pub fn allowed_frameworks(app_type: &str) -> Option<&'static [NamedValue]> {
    match app_type {
        "macos" => Some(&[("swiftui", "SwiftUI")]),
        "cross-platform" => Some(&[
            ("tauri", "Tauri"),
            ("electron", "Electron"),
            ("flutter", "Flutter"),
        ]),
        _ => None,
    }
}

fn kebab_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z][a-z0-9-]*$").unwrap())
}

fn pascal_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Z][a-zA-Z0-9]*$").unwrap())
}

/// 项目目录名规则：web 类（含数学库项目）与 free 用小写连字符；其余
/// （移动端、桌面、游戏）用大驼峰。
pub fn uses_kebab_name(app_type: &str) -> bool {
    matches!(
        app_type,
        "web" | "devops" | "katex" | "mathjax" | "mathjs" | "free"
    )
}

pub fn name_pattern_for(app_type: &str) -> &'static Regex {
    if uses_kebab_name(app_type) {
        kebab_regex()
    } else {
        pascal_regex()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn home_flags_default_is_all_false() {
        let flags: HomeFlags = toml::from_str("").unwrap();
        assert_eq!(flags, HomeFlags::default());
        assert!(flags.kinds().is_empty());
        assert!(!flags.has_free());
    }

    #[test]
    fn home_flags_parses_legacy_mobile_only_config() {
        let flags: HomeFlags = toml::from_str("is_mobile_home = true\n").unwrap();
        assert!(flags.is_mobile_home);
        assert!(!flags.is_desktop_home);
        assert_eq!(flags.kinds(), vec![HomeKind::Mobile]);
        assert!(!flags.has_free(), "mobile-only home must not offer free");
    }

    #[test]
    fn home_flags_serializes_as_flat_keys() {
        let flags = HomeFlags {
            is_mobile_home: true,
            is_desktop_home: true,
            is_game_home: false,
            is_math_home: true,
        };
        let json = serde_json::to_value(flags).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "is_mobile_home": true,
                "is_desktop_home": true,
                "is_game_home": false,
                "is_math_home": true
            })
        );
        let back: HomeFlags = serde_json::from_value(json).unwrap();
        assert_eq!(back, flags);
    }

    #[test]
    fn kinds_keep_fixed_order() {
        let flags = HomeFlags {
            is_math_home: true,
            is_game_home: true,
            is_desktop_home: true,
            is_mobile_home: true,
        };
        assert_eq!(
            flags.kinds(),
            vec![HomeKind::Mobile, HomeKind::Desktop, HomeKind::Game, HomeKind::Math]
        );
        assert!(flags.has_free());
    }

    #[test]
    fn free_needs_desktop_game_or_math() {
        assert!(HomeFlags {
            is_game_home: true,
            ..Default::default()
        }
        .has_free());
        assert!(HomeFlags {
            is_math_home: true,
            ..Default::default()
        }
        .has_free());
        assert!(HomeFlags {
            is_desktop_home: true,
            ..Default::default()
        }
        .has_free());
    }

    #[test]
    fn required_kind_per_app_type() {
        for t in ["harmonyos", "ios", "android"] {
            assert_eq!(required_home_kind(t), Some(HomeKind::Mobile), "{t}");
        }
        for t in ["macos", "cross-platform"] {
            assert_eq!(required_home_kind(t), Some(HomeKind::Desktop), "{t}");
        }
        for t in ["godot", "unity", "unreal"] {
            assert_eq!(required_home_kind(t), Some(HomeKind::Game), "{t}");
        }
        for t in ["katex", "mathjax", "mathjs"] {
            assert_eq!(required_home_kind(t), Some(HomeKind::Math), "{t}");
        }
        for t in ["web", "devops", "free"] {
            assert_eq!(required_home_kind(t), None, "{t}");
        }
    }

    #[test]
    fn frameworks_only_where_meaningful() {
        let values: Vec<&str> = allowed_frameworks("cross-platform")
            .unwrap()
            .iter()
            .map(|(v, _)| *v)
            .collect();
        assert_eq!(values, vec!["tauri", "electron", "flutter"]);
        assert_eq!(allowed_frameworks("macos").unwrap()[0].0, "swiftui");
        for t in ["web", "devops", "free", "ios", "godot", "katex"] {
            assert!(allowed_frameworks(t).is_none(), "{t}");
        }
    }

    #[test]
    fn name_pattern_per_app_type() {
        for t in ["web", "devops", "free", "katex", "mathjax", "mathjs"] {
            assert!(name_pattern_for(t).is_match("my-tool-2"), "{t}");
            assert!(!name_pattern_for(t).is_match("MyTool"), "{t}");
        }
        for t in ["harmonyos", "ios", "android", "macos", "cross-platform", "godot", "unity", "unreal"] {
            assert!(name_pattern_for(t).is_match("MyTool2"), "{t}");
            assert!(!name_pattern_for(t).is_match("my-tool"), "{t}");
        }
    }

    #[test]
    fn app_type_table_is_consistent() {
        let mut seen = std::collections::HashSet::new();
        for (v, display) in APP_TYPES {
            assert!(seen.insert(*v), "duplicate app type {v}");
            assert!(!display.is_empty());
            assert_eq!(display_name(v), *display);
            assert!(is_known_app_type(v));
        }
        assert_eq!(display_name("nope"), "Unknown");
        assert!(!is_known_app_type("nope"));
        assert!(is_free("free"));
        assert!(!is_free("web"));
    }
}
