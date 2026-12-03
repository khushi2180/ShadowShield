use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use crate::paths::{desktop_config_dir, launch_agents_dir};

pub const MIN_WINDOW_WIDTH: u32 = 360;
pub const MIN_WINDOW_HEIGHT: u32 = 460;
pub const MAX_SAVED_WINDOW_WIDTH: u32 = 3840;
pub const MAX_SAVED_WINDOW_HEIGHT: u32 = 2400;
pub const DEFAULT_WINDOW_WIDTH: u32 = 880;
pub const DEFAULT_WINDOW_HEIGHT: u32 = 680;
const SETTINGS_FILENAME: &str = "desktop-settings.json";
const LAUNCH_AGENT_PLIST: &str = "com.shadowshield.desktop.plist";

#[cfg(unix)]
const LOCK_EX: i32 = 2;
#[cfg(unix)]
const LOCK_NB: i32 = 4;
#[cfg(unix)]
const LOCK_UN: i32 = 8;

#[cfg(unix)]
extern "C" {
    fn flock(fd: i32, operation: i32) -> i32;
}

#[cfg(target_os = "macos")]
extern "C" {
    fn geteuid() -> u32;
}

/// Non-sensitive window size & position remembered when `remember_window_size` is enabled.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WindowBounds {
    pub width: u32,
    pub height: u32,
    pub x: Option<i32>,
    pub y: Option<i32>,
}

impl WindowBounds {
    /// Clamps persisted dimensions to valid interactive ranges so off-screen or tiny sizes cannot trap UI.
    pub fn sanitized(self) -> Self {
        let width = self.width.clamp(MIN_WINDOW_WIDTH, MAX_SAVED_WINDOW_WIDTH);
        let height = self
            .height
            .clamp(MIN_WINDOW_HEIGHT, MAX_SAVED_WINDOW_HEIGHT);
        let (x, y) = match (self.x, self.y) {
            (Some(xv), Some(yv))
                if (-4000..=8000).contains(&xv) && (-4000..=8000).contains(&yv) =>
            {
                (Some(xv), Some(yv))
            }
            _ => (None, None),
        };
        Self {
            width,
            height,
            x,
            y,
        }
    }
}

/// Strictly non-sensitive application preferences persisted cleanly to disk.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct DesktopSettings {
    pub auto_start_agent: bool,
    pub launch_chrome_on_launch_all: bool,
    pub launch_vscode_on_launch_all: bool,
    pub remember_window_size: bool,
    pub launch_at_login: bool,
    pub window_bounds: Option<WindowBounds>,
}

impl Default for DesktopSettings {
    fn default() -> Self {
        Self {
            auto_start_agent: true,
            launch_chrome_on_launch_all: true,
            launch_vscode_on_launch_all: true,
            remember_window_size: true,
            launch_at_login: false, // Disabled by default; requires explicit user opt-in.
            window_bounds: None,
        }
    }
}

/// Safe file-backed settings & macOS LaunchAgent manager.
#[derive(Debug, Clone)]
pub struct SettingsStore {
    pub config_dir: PathBuf,
    pub launch_agents_dir: PathBuf,
}

impl Default for SettingsStore {
    fn default() -> Self {
        Self {
            config_dir: desktop_config_dir(),
            launch_agents_dir: launch_agents_dir(),
        }
    }
}

impl SettingsStore {
    pub fn new(config_dir: PathBuf, launch_agents_dir: PathBuf) -> Self {
        Self {
            config_dir,
            launch_agents_dir,
        }
    }

    pub fn settings_path(&self) -> PathBuf {
        self.config_dir.join(SETTINGS_FILENAME)
    }

    pub fn launch_agent_plist_path(&self) -> PathBuf {
        self.launch_agents_dir.join(LAUNCH_AGENT_PLIST)
    }

    /// Loads persisted settings; corrupt or absent files fall back cleanly to defaults.
    pub fn load(&self) -> DesktopSettings {
        let path = self.settings_path();
        let Ok(raw) = fs::read_to_string(&path) else {
            return DesktopSettings::default();
        };
        match serde_json::from_str::<DesktopSettings>(&raw) {
            Ok(mut parsed) => {
                parsed.window_bounds = parsed.window_bounds.map(WindowBounds::sanitized);
                parsed
            }
            Err(_) => DesktopSettings::default(),
        }
    }

    /// Atomically persists settings with `0700` dir and `0600` file permissions on Unix.
    pub fn save(&self, settings: &DesktopSettings) -> Result<(), String> {
        ensure_private_dir(&self.config_dir).map_err(|e| format!("config_dir error: {}", e))?;

        let mut clean = settings.clone();
        if !clean.remember_window_size {
            clean.window_bounds = None;
        } else {
            clean.window_bounds = clean.window_bounds.map(WindowBounds::sanitized);
        }

        let json = serde_json::to_string_pretty(&clean)
            .map_err(|e| format!("serialize settings error: {}", e))?;

        let dest = self.settings_path();
        let tmp = dest.with_extension("json.tmp");

        {
            let mut f =
                open_private_file(&tmp).map_err(|e| format!("write settings error: {}", e))?;
            f.write_all(json.as_bytes())
                .and_then(|_| f.sync_all())
                .map_err(|e| format!("flush settings error: {}", e))?;
        }

        fs::rename(&tmp, &dest).map_err(|e| format!("rename settings error: {}", e))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&dest, fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    /// Configures or removes the user-scoped macOS LaunchAgent (`~/Library/LaunchAgents`).
    #[cfg(target_os = "macos")]
    pub fn apply_launch_at_login(
        &self,
        enabled: bool,
        app_executable: &Path,
    ) -> Result<(), String> {
        let plist_path = self.launch_agent_plist_path();
        if !enabled {
            // Unload any active user LaunchAgent registration before deleting the plist so no
            // orphaned launchd state persists across disable/uninstall cycles.
            if std::env::var_os("SHADOWSHIELD_LAUNCH_AGENTS_DIR").is_none() && plist_path.exists() {
                let uid = unsafe { geteuid() };
                let _ = std::process::Command::new("/bin/launchctl")
                    .args(["bootout", &format!("gui/{}", uid)])
                    .arg(&plist_path)
                    .output();
            }
            if plist_path.exists() {
                fs::remove_file(&plist_path)
                    .map_err(|e| format!("Failed removing launch agent: {}", e))?;
            }
            return Ok(());
        }

        if !app_executable.is_file() {
            return Err("Desktop executable path unavailable for Launch at Login".to_string());
        }

        fs::create_dir_all(&self.launch_agents_dir)
            .map_err(|e| format!("Failed creating LaunchAgents directory: {}", e))?;

        let exe_escaped = xml_escape(&app_executable.to_string_lossy());
        let plist = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\">\n\
<dict>\n\
  <key>Label</key>\n\
  <string>com.shadowshield.desktop</string>\n\
  <key>ProgramArguments</key>\n\
  <array>\n\
    <string>{}</string>\n\
  </array>\n\
  <key>RunAtLoad</key>\n\
  <true/>\n\
  <key>KeepAlive</key>\n\
  <false/>\n\
</dict>\n\
</plist>\n",
            exe_escaped
        );

        let tmp = plist_path.with_extension("plist.tmp");
        fs::write(&tmp, plist.as_bytes()).map_err(|e| format!("Failed writing plist: {}", e))?;
        fs::rename(&tmp, &plist_path).map_err(|e| format!("Failed installing plist: {}", e))?;
        Ok(())
    }

    #[cfg(not(target_os = "macos"))]
    pub fn apply_launch_at_login(
        &self,
        enabled: bool,
        _app_executable: &Path,
    ) -> Result<(), String> {
        if !enabled {
            return Ok(());
        }
        Err("Launch at login is supported on macOS only".to_string())
    }
}

/// Advisory kernel `flock` preserving single desktop application instance invariants.
#[derive(Debug)]
pub struct DesktopInstanceLock {
    #[allow(dead_code)]
    file: File,
}

impl DesktopInstanceLock {
    pub fn acquire(config_dir: &Path) -> io::Result<Self> {
        ensure_private_dir(config_dir)?;
        let lock_path = config_dir.join("desktop.lock");

        let mut opts = OpenOptions::new();
        opts.create(true).read(true).write(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&lock_path)?;

        #[cfg(unix)]
        {
            use std::os::unix::io::AsRawFd;
            let rc = unsafe { flock(file.as_raw_fd(), LOCK_EX | LOCK_NB) };
            if rc != 0 {
                return Err(io::Error::new(
                    io::ErrorKind::AddrInUse,
                    "ShadowShield Desktop is already running",
                ));
            }
        }

        let _ = file.set_len(0);
        let _ = write!(file, "{}", std::process::id());
        let _ = file.sync_data();
        Ok(Self { file })
    }
}

impl Drop for DesktopInstanceLock {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            use std::os::unix::io::AsRawFd;
            unsafe {
                flock(self.file.as_raw_fd(), LOCK_UN);
            }
        }
    }
}

fn ensure_private_dir(dir: &Path) -> io::Result<()> {
    if !dir.exists() {
        fs::create_dir_all(dir)?;
    }
    let meta = fs::symlink_metadata(dir)?;
    if meta.file_type().is_symlink() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Config directory cannot be a symlink",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn open_private_file(path: &Path) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.create(true).write(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

#[cfg(target_os = "macos")]
fn xml_escape(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}
