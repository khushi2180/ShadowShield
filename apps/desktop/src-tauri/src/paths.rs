use std::env;
use std::fs;
use std::path::{Path, PathBuf};

/// Resolution metadata for a bundled or local ShadowShield executable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BinaryResolution {
    pub path: Option<PathBuf>,
    pub source: &'static str,
    pub executable: bool,
}

impl BinaryResolution {
    pub fn missing() -> Self {
        Self {
            path: None,
            source: "missing",
            executable: false,
        }
    }
}

/// Returns the host target triple compiled into this desktop crate (used only for dev sidecar fallback).
pub fn host_target_triple() -> &'static str {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        "aarch64-apple-darwin"
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        "x86_64-apple-darwin"
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        "x86_64-unknown-linux-gnu"
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        "aarch64-unknown-linux-gnu"
    }
    #[cfg(not(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "aarch64"),
    )))]
    {
        "unknown"
    }
}

/// Checks whether `path` is an existing, non-symlink regular file with executable permissions.
pub fn is_strict_executable(path: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Checks whether `path` resolves to an existing executable file (allowing vendor symlinks like `/usr/local/bin/code`).
pub fn is_cli_executable(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Resolves a bundled sidecar binary (`shadowshield-agent` or `shadowshield-native-host`)
/// cleanly without hardcoded developer paths or requiring cargo/dev tools at runtime.
pub fn resolve_sidecar_binary(
    binary_name: &str,
    env_override_var: &str,
    resource_dir: Option<&Path>,
) -> BinaryResolution {
    if let Ok(raw) = env::var(env_override_var) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if is_strict_executable(&p) {
                return BinaryResolution {
                    path: Some(p),
                    source: "env_override",
                    executable: true,
                };
            }
            return BinaryResolution {
                path: Some(p),
                source: "env_override_invalid",
                executable: false,
            };
        }
    }

    // 1. Tauri v2 bundled externalBin sidecar location: co-located next to desktop executable.
    if let Ok(exe) = env::current_exe() {
        if let Some(dir) = exe.parent() {
            let colocated = dir.join(binary_name);
            if is_strict_executable(&colocated) {
                return BinaryResolution {
                    path: Some(colocated),
                    source: "bundled_sidecar",
                    executable: true,
                };
            }
            let triple_colocated = dir.join(format!("{}-{}", binary_name, host_target_triple()));
            if is_strict_executable(&triple_colocated) {
                return BinaryResolution {
                    path: Some(triple_colocated),
                    source: "bundled_sidecar",
                    executable: true,
                };
            }
        }
    }

    // 2. Staged resources/binaries fallback (e.g. inside resource bundle or Tauri dev run).
    if let Some(res_dir) = resource_dir {
        for candidate in [
            res_dir.join(binary_name),
            res_dir.join("binaries").join(binary_name),
            res_dir
                .join("binaries")
                .join(format!("{}-{}", binary_name, host_target_triple())),
        ] {
            if is_strict_executable(&candidate) {
                return BinaryResolution {
                    path: Some(candidate),
                    source: "resource_bundle",
                    executable: true,
                };
            }
        }
    }

    // 3. Development staging dir (`apps/desktop/src-tauri/binaries/<name>-<triple>`).
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let staged_dev =
        manifest_dir
            .join("binaries")
            .join(format!("{}-{}", binary_name, host_target_triple()));
    if is_strict_executable(&staged_dev) {
        return BinaryResolution {
            path: Some(staged_dev),
            source: "dev_staged_sidecar",
            executable: true,
        };
    }

    BinaryResolution::missing()
}

/// Resolves the packaged `shadowshield.vsix` path from app bundle resources or staged dev assets.
pub fn resolve_bundled_vsix(resource_dir: Option<&Path>) -> Option<PathBuf> {
    if let Ok(raw) = env::var("SHADOWSHIELD_VSIX_PATH") {
        let p = PathBuf::from(raw.trim());
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(res) = resource_dir {
        let bundled = res.join("shadowshield.vsix");
        if bundled.is_file() {
            return Some(bundled);
        }
    }
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let staged = manifest_dir.join("resources").join("shadowshield.vsix");
    if staged.is_file() {
        return Some(staged);
    }
    None
}

/// Resolves the Chrome extension distribution folder from app resources or workspace dev tree.
pub fn resolve_extension_bundle_dir(resource_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(res) = resource_dir {
        let bundled = res.join("chrome-extension");
        if bundled.join("manifest.json").is_file() {
            return Some(bundled);
        }
    }
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let staged = manifest_dir.join("resources").join("chrome-extension");
    if staged.join("manifest.json").is_file() {
        return Some(staged);
    }
    None
}

/// Resolves the desktop preferences directory (`~/Library/Application Support/ShadowShield`).
pub fn desktop_config_dir() -> PathBuf {
    if let Ok(dir) = env::var("SHADOWSHIELD_DESKTOP_CONFIG_DIR") {
        return PathBuf::from(dir);
    }
    if let Ok(home) = env::var("HOME") {
        PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join("ShadowShield")
    } else {
        env::temp_dir().join("shadowshield-desktop")
    }
}

/// Resolves the user LaunchAgents directory (`~/Library/LaunchAgents`).
pub fn launch_agents_dir() -> PathBuf {
    if let Ok(dir) = env::var("SHADOWSHIELD_LAUNCH_AGENTS_DIR") {
        return PathBuf::from(dir);
    }
    if let Ok(home) = env::var("HOME") {
        PathBuf::from(home).join("Library").join("LaunchAgents")
    } else {
        env::temp_dir().join("LaunchAgents")
    }
}

/// Resolves the Google Chrome Native Messaging Hosts directory.
pub fn chrome_native_messaging_dir() -> PathBuf {
    if let Ok(dir) = env::var("SHADOWSHIELD_CHROME_NM_DIR") {
        return PathBuf::from(dir);
    }
    if let Ok(home) = env::var("HOME") {
        PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join("Google")
            .join("Chrome")
            .join("NativeMessagingHosts")
    } else {
        env::temp_dir().join("Chrome").join("NativeMessagingHosts")
    }
}

/// Resolves Google Chrome user data `Default/Extensions` directory for non-invasive read-only detection.
pub fn chrome_extensions_dir() -> PathBuf {
    if let Ok(dir) = env::var("SHADOWSHIELD_CHROME_EXTENSIONS_DIR") {
        return PathBuf::from(dir);
    }
    if let Ok(home) = env::var("HOME") {
        PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join("Google")
            .join("Chrome")
            .join("Default")
            .join("Extensions")
    } else {
        env::temp_dir().join("Chrome").join("Extensions")
    }
}

/// Resolves Google Chrome `.app` bundle path on macOS without shell lookup.
pub fn resolve_chrome_app() -> Option<PathBuf> {
    if let Ok(raw) = env::var("SHADOWSHIELD_CHROME_APP") {
        let p = PathBuf::from(raw.trim());
        if p.exists() {
            return Some(p);
        }
        return None;
    }

    let mut candidates = vec![PathBuf::from("/Applications/Google Chrome.app")];
    if let Ok(home) = env::var("HOME") {
        candidates.push(
            PathBuf::from(home)
                .join("Applications")
                .join("Google Chrome.app"),
        );
    }
    candidates.into_iter().find(|p| p.exists())
}

/// Resolves Visual Studio Code `.app` bundle path cleanly.
pub fn resolve_vscode_app() -> Option<PathBuf> {
    if let Ok(raw) = env::var("SHADOWSHIELD_VSCODE_APP") {
        let p = PathBuf::from(raw.trim());
        if p.exists() {
            return Some(p);
        }
        return None;
    }

    let mut candidates = vec![PathBuf::from("/Applications/Visual Studio Code.app")];
    if let Ok(home) = env::var("HOME") {
        candidates.push(
            PathBuf::from(home)
                .join("Applications")
                .join("Visual Studio Code.app"),
        );
    }
    candidates.into_iter().find(|p| p.exists())
}

/// Resolves the `code` CLI executable using fixed known macOS locations cleanly (zero shell invocation).
pub fn resolve_vscode_cli() -> Option<PathBuf> {
    if let Ok(raw) = env::var("SHADOWSHIELD_VSCODE_CLI") {
        let p = PathBuf::from(raw.trim());
        if is_cli_executable(&p) {
            return Some(p);
        }
        return None;
    }

    let mut candidates = vec![
        PathBuf::from("/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"),
        PathBuf::from("/usr/local/bin/code"),
        PathBuf::from("/opt/homebrew/bin/code"),
    ];
    if let Ok(home) = env::var("HOME") {
        candidates.push(
            PathBuf::from(home)
                .join("Applications")
                .join("Visual Studio Code.app")
                .join("Contents")
                .join("Resources")
                .join("app")
                .join("bin")
                .join("code"),
        );
    }
    candidates.into_iter().find(|p| is_cli_executable(p))
}

/// Redacts local user home prefix cleanly before returning any path string to UI diagnostics.
pub fn redact_home_prefix(path: &Path) -> String {
    let raw = path.to_string_lossy().to_string();
    if let Ok(home) = env::var("HOME") {
        if !home.is_empty() && raw.starts_with(&home) {
            return format!("~{}", &raw[home.len()..]);
        }
    }
    raw
}
