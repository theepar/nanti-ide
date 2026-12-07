//! The shells the terminal can start: found on this machine, and which one is the default.
use std::path::{Path, PathBuf};

use crate::model::Model;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Profile {
    pub name: String,
    pub program: String,
    pub args: Vec<String>,
}

fn profile(name: &str, program: impl Into<String>, args: &[&str]) -> Profile {
    Profile {
        name: name.to_owned(),
        program: program.into(),
        args: args.iter().map(|a| (*a).to_owned()).collect(),
    }
}

fn on_path(exe: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|d| d.join(exe))
        .find(|p| p.is_file())
}

/// Distribution names from `wsl -l -q`, which prints UTF-16 with a byte order mark and a NUL after each character.
pub fn parse_wsl_list(bytes: &[u8]) -> Vec<String> {
    let units: Vec<u16> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|c| u16::from_le_bytes(*c))
        .collect();
    let text = String::from_utf16_lossy(&units);
    text.trim_start_matches('\u{feff}')
        .lines()
        .map(|l| l.trim().trim_end_matches('\0').to_owned())
        .filter(|l| !l.is_empty() && !l.starts_with("docker-desktop"))
        .collect()
}

fn wsl_distros() -> Vec<String> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let out = std::process::Command::new("wsl.exe")
            .args(["-l", "-q"])
            .stdin(std::process::Stdio::null())
            .output();
        let _ = tx.send(out.map(|o| o.stdout).unwrap_or_default());
    });
    rx.recv_timeout(std::time::Duration::from_millis(1500))
        .map(|b| parse_wsl_list(&b))
        .unwrap_or_default()
}

fn git_bash() -> Option<PathBuf> {
    let from_git = on_path("git.exe").and_then(|g| {
        let root = g.parent()?.parent()?.to_path_buf();
        [
            root.join("bin").join("bash.exe"),
            root.join("..").join("bin").join("bash.exe"),
        ]
        .into_iter()
        .find(|p| p.is_file())
    });
    from_git.or_else(|| {
        let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
        [
            Some(PathBuf::from(r"C:\Program Files\Git\bin\bash.exe")),
            Some(PathBuf::from(r"C:\Program Files (x86)\Git\bin\bash.exe")),
            local.map(|l| l.join(r"Programs\Git\bin\bash.exe")),
        ]
        .into_iter()
        .flatten()
        .find(|p| p.is_file())
    })
}

#[cfg(windows)]
pub fn detect() -> Vec<Profile> {
    let mut out = Vec::new();
    match on_path("pwsh.exe") {
        Some(p) => {
            out.push(profile("PowerShell", p.to_string_lossy(), &["-NoLogo"]));
            out.push(profile(
                "Windows PowerShell",
                "powershell.exe",
                &["-NoLogo"],
            ));
        }
        None => out.push(profile("PowerShell", "powershell.exe", &["-NoLogo"])),
    }
    if let Some(p) = git_bash() {
        out.push(profile("Git Bash", p.to_string_lossy(), &["--login", "-i"]));
    }
    let cmd = std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".to_owned());
    out.push(profile("Command Prompt", cmd, &[]));
    if on_path("wsl.exe").is_some() {
        for d in wsl_distros() {
            out.push(profile(&format!("{d} (WSL)"), "wsl.exe", &["-d", &d]));
        }
    }
    out
}

#[cfg(not(windows))]
pub fn detect() -> Vec<Profile> {
    let _ = (git_bash, wsl_distros);
    let listed = std::fs::read_to_string("/etc/shells").unwrap_or_default();
    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<Profile> = listed
        .lines()
        .map(str::trim)
        .filter(|l| l.starts_with('/') && Path::new(l).is_file())
        .filter_map(|l| {
            let name = Path::new(l).file_name()?.to_string_lossy().into_owned();
            seen.insert(name.clone()).then(|| profile(&name, l, &[]))
        })
        .collect();
    if let Ok(shell) = std::env::var("SHELL")
        && let Some(i) = out.iter().position(|p| p.program == shell)
    {
        let first = out.remove(i);
        out.insert(0, first);
    }
    out
}

const FILE: &str = "terminal.json";

/// The default profile is kept whole, so starting a terminal never has to look for shells first.
pub fn load_default(config_dir: &Path) -> Option<Profile> {
    let text = std::fs::read_to_string(config_dir.join(FILE)).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    let p = &v["defaultProfile"];
    Some(Profile {
        name: p["name"].as_str()?.to_owned(),
        program: p["program"].as_str()?.to_owned(),
        args: p["args"]
            .as_array()?
            .iter()
            .filter_map(|a| a.as_str().map(str::to_owned))
            .collect(),
    })
}

pub fn save_default(config_dir: &Path, p: &Profile) {
    let _ = std::fs::create_dir_all(config_dir);
    let body = serde_json::json!({
        "defaultProfile": { "name": p.name, "program": p.program, "args": p.args }
    })
    .to_string();
    let _ = std::fs::write(config_dir.join(FILE), body);
}

impl Model {
    /// The shells found on this machine, looked for the first time they are needed.
    pub fn terminal_profile_list(&mut self) -> &[Profile] {
        self.terminal_profiles.get_or_insert_with(detect)
    }

    pub fn open_terminal_profile_menu(&mut self, x: f32, y: f32) {
        self.terminal_profile_list();
        self.close_menus();
        self.terminal_menu = Some((x, y));
    }

    /// Starts a terminal with the named profile.
    pub fn run_terminal_profile(&mut self, name: &str) {
        self.close_menus();
        self.show_terminal_panel();
        self.terminal_profile_request = Some(name.to_owned());
    }

    pub fn set_default_terminal_profile(&mut self, name: &str) {
        let Some(p) = self
            .terminal_profile_list()
            .iter()
            .find(|p| p.name == name)
            .cloned()
        else {
            return;
        };
        if let Some(dir) = &self.config_dir {
            save_default(dir, &p);
        }
        self.message = Some(format!("Default terminal profile: {name}"));
        self.terminal_default = Some(p);
    }

    pub fn default_terminal_profile(&mut self) -> Option<Profile> {
        if self.terminal_default.is_none()
            && let Some(dir) = &self.config_dir
        {
            self.terminal_default = load_default(dir);
        }
        self.terminal_default.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn utf16(s: &str) -> Vec<u8> {
        let mut b = vec![0xff, 0xfe];
        for u in s.encode_utf16() {
            b.extend(u.to_le_bytes());
        }
        b
    }

    #[test]
    fn wsl_distribution_names_are_read_from_utf16() {
        let got = parse_wsl_list(&utf16("Debian\r\nUbuntu-22.04\r\ndocker-desktop\r\n\r\n"));
        assert_eq!(got, vec!["Debian", "Ubuntu-22.04"]);
        assert!(parse_wsl_list(&[]).is_empty());
    }

    #[test]
    fn the_default_profile_is_kept_in_the_config_folder() {
        let dir = std::env::temp_dir().join(format!("nanti-term-prof-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(load_default(&dir), None);
        let bash = profile("Git Bash", "bash.exe", &["--login"]);
        save_default(&dir, &bash);
        assert_eq!(load_default(&dir), Some(bash));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn this_machine_has_at_least_one_shell() {
        assert!(!detect().is_empty());
    }
}
