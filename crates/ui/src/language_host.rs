//! A second extension host that only serves language features (hover for now) from the installed extensions,
//! apart from the host that runs the chat panel, so a slow language server never stalls the panel.
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::time::Duration;

use serde_json::{Value, json};

use crate::extensions::Extension;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Debug)]
pub enum LangCommand {
    DocOpen {
        uri: String,
        language_id: String,
        version: u64,
        text: String,
    },
    DocChange {
        uri: String,
        version: u64,
        text: String,
    },
    DocSave {
        uri: String,
    },
    DocClose {
        uri: String,
    },
    Hover {
        id: u64,
        uri: String,
        line: usize,
        character: usize,
    },
    Shutdown,
}

#[derive(Debug)]
pub enum LangEvent {
    /// Markdown blocks from every provider that answered; empty when nobody had anything to say.
    Hover { id: u64, contents: Vec<String> },
}

pub struct LanguageHost {
    tx: Sender<LangCommand>,
    rx: Receiver<LangEvent>,
}

impl LanguageHost {
    pub fn spawn(
        node: String,
        entry: PathBuf,
        workspace: Option<PathBuf>,
        extension_dirs: Vec<PathBuf>,
    ) -> Self {
        let (tx, cmds) = mpsc::channel();
        let (events, rx) = mpsc::channel();
        std::thread::spawn(move || {
            if let Err(e) = run(
                &node,
                &entry,
                workspace.as_deref(),
                &extension_dirs,
                &cmds,
                &events,
            ) {
                eprintln!("language host stopped: {e}");
            }
        });
        Self { tx, rx }
    }

    pub fn send(&self, cmd: LangCommand) {
        let _ = self.tx.send(cmd);
    }

    pub fn poll(&self) -> Vec<LangEvent> {
        self.rx.try_iter().collect()
    }
}

impl Drop for LanguageHost {
    fn drop(&mut self) {
        let _ = self.tx.send(LangCommand::Shutdown);
    }
}

fn run(
    node: &str,
    entry: &Path,
    workspace: Option<&Path>,
    extension_dirs: &[PathBuf],
    cmds: &Receiver<LangCommand>,
    events: &Sender<LangEvent>,
) -> Result<(), app::host::HostError> {
    let folders: Vec<&Path> = workspace.into_iter().collect();
    let mut host = app::host::ExtensionHost::spawn_with_workspace(node, entry, &folders)?;
    host.set_timeout(REQUEST_TIMEOUT);
    for dir in extension_dirs {
        if let Err(e) = host.load_extension(dir) {
            eprintln!("language host: cannot load {}: {e}", dir.display());
        }
    }
    loop {
        match cmds.recv_timeout(Duration::from_millis(100)) {
            Ok(LangCommand::Shutdown) | Err(RecvTimeoutError::Disconnected) => {
                return host.shutdown();
            }
            Ok(cmd) => {
                if let Some(event) = handle(&mut host, cmd)? {
                    let _ = events.send(event);
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
        }
        // Nothing here listens to what the extensions say; keep the queue from growing.
        drop(host.take_notifications());
    }
}

fn handle(
    host: &mut app::host::ExtensionHost,
    cmd: LangCommand,
) -> Result<Option<LangEvent>, app::host::HostError> {
    let (method, params) = match cmd {
        LangCommand::DocOpen {
            uri,
            language_id,
            version,
            text,
        } => (
            "workspace.didOpenTextDocument",
            json!({ "uri": uri, "languageId": language_id, "version": version, "text": text }),
        ),
        LangCommand::DocChange { uri, version, text } => (
            "workspace.didChangeTextDocument",
            json!({ "uri": uri, "version": version, "text": text }),
        ),
        LangCommand::DocSave { uri } => ("workspace.didSaveTextDocument", json!({ "uri": uri })),
        LangCommand::DocClose { uri } => ("workspace.didCloseTextDocument", json!({ "uri": uri })),
        LangCommand::Hover {
            id,
            uri,
            line,
            character,
        } => {
            let answer = host
                .request(
                    "language.hover",
                    json!({ "uri": uri, "line": line, "character": character }),
                )
                .unwrap_or(Value::Null);
            let contents = answer["contents"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default();
            return Ok(Some(LangEvent::Hover { id, contents }));
        }
        LangCommand::Shutdown => return Ok(None),
    };
    match host.request(method, params) {
        Ok(_) => Ok(None),
        Err(app::host::HostError::Closed) => Err(app::host::HostError::Closed),
        Err(e) => {
            eprintln!("language host: {method}: {e}");
            Ok(None)
        }
    }
}

/// Installed extensions worth loading into the language host: they run code and either name languages or wait for one.
pub fn eligible(extensions: &[Extension], skip: Option<&Path>) -> Vec<PathBuf> {
    extensions
        .iter()
        .filter(|e| skip != Some(e.dir.as_path()))
        .filter(|e| wakes_on_language(&e.dir))
        .map(|e| e.dir.clone())
        .collect()
}

fn wakes_on_language(dir: &Path) -> bool {
    let Ok(text) = std::fs::read_to_string(dir.join("package.json")) else {
        return false;
    };
    let Ok(manifest) = serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) else {
        return false;
    };
    if manifest["main"].as_str().is_none() {
        return false;
    }
    let events = manifest["activationEvents"].as_array();
    events.is_some_and(|a| {
        a.iter()
            .any(|v| v.as_str().is_some_and(|s| s.starts_with("onLanguage:")))
    }) || manifest["contributes"]["languages"]
        .as_array()
        .is_some_and(|a| !a.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ext(dir: &Path, manifest: &str) -> Extension {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join("package.json"), manifest).unwrap();
        Extension {
            dir: dir.to_path_buf(),
            id: String::new(),
            display_name: String::new(),
            version: String::new(),
            description: String::new(),
            engine: String::new(),
            view_type: None,
            commands: 0,
            publisher: String::new(),
            icon: None,
            contributed_commands: Vec::new(),
        }
    }

    #[test]
    fn only_extensions_with_code_and_language_hooks_are_loaded() {
        let root = std::env::temp_dir().join(format!("nanti-langhost-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let list = vec![
            ext(
                &root.join("a"),
                r#"{"main":"x.js","activationEvents":["onLanguage:toml"]}"#,
            ),
            ext(
                &root.join("b"),
                r#"{"main":"x.js","contributes":{"languages":[{"id":"x"}]}}"#,
            ),
            ext(
                &root.join("c"),
                r#"{"main":"x.js","activationEvents":["onStartupFinished"]}"#,
            ),
            ext(
                &root.join("d"),
                r#"{"contributes":{"languages":[{"id":"x"}]}}"#,
            ),
            ext(
                &root.join("e"),
                r#"{"main":"x.js","activationEvents":["onLanguage:go"]}"#,
            ),
        ];
        let got = eligible(&list, Some(&root.join("e")));
        assert_eq!(got, vec![root.join("a"), root.join("b")]);
        let _ = std::fs::remove_dir_all(&root);
    }
}
