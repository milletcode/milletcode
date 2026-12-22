/// Templates for generating Makefile and README.md for new projects.

use crate::projects::app_type;

/// Generate a Makefile based on selected languages and app type.
/// Always includes: `dev`, `kill-ports`, `restart` targets.
pub fn generate_makefile(
    project_name: &str,
    app_type: &str,
    languages: &[String],
    frontend_port: u16,
    backend_port: u16,
) -> String {
    let mut content = String::new();

    // Determine which ports are needed. Only web frontends and the four backend
    // languages have a standard dev server command; swift / dart / csharp / cpp /
    // gdscript get no ports at all (nothing listens on them).
    let has_backend = languages.iter().any(|l| matches!(l.as_str(), "rust" | "golang" | "python" | "java"));
    let has_frontend = languages.iter().any(|l| matches!(l.as_str(), "react" | "vue" | "svelte" | "typescript" | "arkts"));

    // Header
    content.push_str(&format!("# {} Makefile\n\n", project_name));
    if has_frontend {
        content.push_str(&format!("FRONTEND_PORT ?= {}\n", frontend_port));
    }
    if has_backend {
        content.push_str(&format!("BACKEND_PORT ?= {}\n", backend_port));
    }
    content.push('\n');

    // .PHONY declaration
    let mut phonies = vec!["dev", "kill-ports", "restart"];
    if has_frontend { phonies.insert(0, "frontend"); }
    if has_backend { phonies.insert(if has_frontend { 1 } else { 0 }, "backend"); }
    content.push_str(&format!(".PHONY: {}\n\n", phonies.join(" ")));

    // dev target
    content.push_str("## 启动所有服务\n");
    if has_frontend && has_backend {
        content.push_str("dev: frontend backend\n\n");
    } else if has_frontend {
        content.push_str("dev: frontend\n\n");
    } else if has_backend {
        content.push_str("dev: backend\n\n");
    } else {
        content.push_str("dev:\n\t@echo \"No dev servers configured.\"\n\n");
    }

    // frontend target
    if has_frontend {
        content.push_str("## 仅启动前端（绑定 0.0.0.0）\n");
        content.push_str("frontend:\n");
        content.push_str("\tcd frontend && npm run dev -- --host 0.0.0.0 --port $(FRONTEND_PORT)\n\n");
    }

    // backend target
    if has_backend {
        let backend_cmd = match languages.iter().find(|l| matches!(l.as_str(), "rust" | "golang" | "python" | "java")).map(|s| s.as_str()) {
            Some("rust") => "cd backend && cargo run -- --host 127.0.0.1 --port $(BACKEND_PORT)",
            Some("golang") => "cd backend && go run . --host 127.0.0.1 --port $(BACKEND_PORT)",
            Some("python") => "cd backend && python main.py --host 127.0.0.1 --port $(BACKEND_PORT)",
            Some("java") => "cd backend && ./gradlew bootRun --args='--server.port=$(BACKEND_PORT)'",
            _ => "@echo \"Backend dev command not configured.\"",
        };
        content.push_str("## 仅启动后端（绑定 127.0.0.1）\n");
        content.push_str("backend:\n");
        content.push_str(&format!("\t{}\n\n", backend_cmd));
    }

    // kill-ports target (cross-platform: macOS + Linux)
    content.push_str("## 杀掉端口进程（兼容 macOS 和 Linux）\n");
    content.push_str("kill-ports:\n");
    if has_frontend {
        // lsof works on both macOS and Linux; fuser as fallback for minimal Linux installs
        content.push_str("\t@lsof -ti:$(FRONTEND_PORT) | xargs kill -9 2>/dev/null || fuser -k $(FRONTEND_PORT)/tcp 2>/dev/null || true\n");
    }
    if has_backend {
        content.push_str("\t@lsof -ti:$(BACKEND_PORT) | xargs kill -9 2>/dev/null || fuser -k $(BACKEND_PORT)/tcp 2>/dev/null || true\n");
    }
    if !has_frontend && !has_backend {
        content.push_str("\t@echo \"No ports to kill.\"\n");
    }
    content.push('\n');

    // restart target
    content.push_str("## 重启所有服务\n");
    content.push_str("restart: kill-ports dev\n");

    content
}

/// Generate a README.md for the project.
pub fn generate_readme(
    project_name: &str,
    app_type: &str,
    languages: &[String],
    framework: Option<&str>,
    description: Option<&str>,
) -> String {
    let mut content = String::new();

    content.push_str(&format!("# {}\n\n", project_name));

    let app_type_display = app_type::display_name(app_type);

    if languages.is_empty() {
        content.push_str(&format!("{} application\n\n", app_type_display));
    } else {
        content.push_str(&format!("{} application — {}\n\n", app_type_display, languages.join(", ")));
    }

    if let Some(framework) = framework {
        let framework_display = app_type::allowed_frameworks(app_type)
            .and_then(|allowed| allowed.iter().find(|(v, _)| *v == framework))
            .map(|(_, d)| *d)
            .unwrap_or(framework);
        content.push_str(&format!("Framework: {}\n\n", framework_display));
    }

    if let Some(desc) = description {
        content.push_str(&format!("{}\n\n", desc));
    }

    content.push_str("## Quick Start\n\n");
    content.push_str("```bash\n");
    content.push_str("make dev\n");
    content.push_str("```\n\n");

    content.push_str("## Available Commands\n\n");
    content.push_str("| Command | Description |\n");
    content.push_str("|---------|-------------|\n");
    content.push_str("| `make dev` | Start development servers |\n");
    content.push_str("| `make kill-ports` | Kill processes on configured ports |\n");
    content.push_str("| `make restart` | Kill ports and restart all servers |\n");

    content
}

/// Generate .milletcode/project.json for the project.
pub fn generate_project_json(
    name: &str,
    app_type: &str,
    description: Option<&str>,
    backend_lang: Option<&str>,
    frontend_lang: Option<&str>,
    style: Option<&str>,
    framework: Option<&str>,
    frontend_port: u16,
    backend_port: u16,
) -> String {
    let mut json = serde_json::json!({
        "name": name,
        "app_type": app_type,
        "languages": {
            "backend": backend_lang.unwrap_or(""),
            "frontend": frontend_lang.unwrap_or(""),
            "style": style.unwrap_or("")
        },
        "ports": {
            "frontend": frontend_port,
            "backend": backend_port
        }
    });

    if let Some(framework) = framework {
        json["languages"]["framework"] = serde_json::Value::String(framework.to_string());
    }

    if let Some(desc) = description {
        json["description"] = serde_json::Value::String(desc.to_string());
    }

    serde_json::to_string_pretty(&json).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn langs(values: &[&str]) -> Vec<String> {
        values.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn typescript_frontend_gets_npm_dev_command() {
        let makefile = generate_makefile("MyApp", "cross-platform", &langs(&["rust", "typescript"]), 5173, 3000);
        assert!(makefile.contains("FRONTEND_PORT ?= 5173"));
        assert!(makefile.contains("BACKEND_PORT ?= 3000"));
        assert!(makefile.contains("npm run dev"));
    }

    #[test]
    fn native_stacks_get_no_dev_servers() {
        for language in ["gdscript", "csharp", "cpp", "dart", "swift"] {
            let makefile = generate_makefile("MyGame", "godot", &langs(&[language]), 5173, 3000);
            assert!(!makefile.contains("FRONTEND_PORT"), "{language}");
            assert!(!makefile.contains("BACKEND_PORT"), "{language}");
            assert!(makefile.contains("No dev servers configured."), "{language}");
        }
        // macOS (SwiftUI + Rust): only the Rust backend has a dev command.
        let makefile = generate_makefile("MyApp", "macos", &langs(&["rust", "swift"]), 5173, 3000);
        assert!(!makefile.contains("FRONTEND_PORT"));
        assert!(makefile.contains("BACKEND_PORT ?= 3000"));
        assert!(makefile.contains("cargo run"));
    }

    #[test]
    fn free_project_without_languages_has_no_dev_servers() {
        let makefile = generate_makefile("my-free", "free", &[], 5173, 3000);
        assert!(makefile.contains("No dev servers configured."));
        assert!(makefile.contains("No ports to kill."));
    }

    #[test]
    fn readme_shows_display_name_and_framework() {
        let readme = generate_readme("MyApp", "cross-platform", &langs(&["rust", "typescript"]), Some("tauri"), None);
        assert!(readme.starts_with("# MyApp\n"));
        assert!(readme.contains("Cross-platform application — rust, typescript"));
        assert_eq!(readme.matches("Framework:").count(), 1);
        assert!(readme.contains("Framework: Tauri"));
    }

    #[test]
    fn project_json_records_framework_only_when_present() {
        let with = generate_project_json("MyApp", "macos", None, Some("rust"), Some("swift"), None, Some("swiftui"), 5173, 3000);
        let json: serde_json::Value = serde_json::from_str(&with).unwrap();
        assert_eq!(json["languages"]["framework"], "swiftui");
        assert_eq!(json["app_type"], "macos");

        let without = generate_project_json("my-app", "web", None, Some("rust"), Some("svelte"), Some("tailwindcss"), None, 5173, 3000);
        let json: serde_json::Value = serde_json::from_str(&without).unwrap();
        assert!(json["languages"].get("framework").is_none());
    }
}
