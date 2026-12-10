//! A second extension host that only serves language features (hover and completion) from the installed extensions,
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
    Definition {
        id: u64,
        uri: String,
        line: usize,
        character: usize,
    },
    Complete {
        id: u64,
        uri: String,
        line: usize,
        character: usize,
        trigger: Option<String>,
    },
    /// Resolves the custom editor of `view_type` for `uri` into the webview `handle`.
    CustomOpen {
        handle: String,
        uri: String,
        view_type: String,
    },
    CustomSave {
        handle: String,
    },
    WebviewMessage {
        handle: String,
        message: Value,
    },
    WebviewDispose {
        handle: String,
    },
    /// Runs an extension command without waiting for it: it may open a quick pick and wait for the answer.
    Execute {
        command: String,
        args: Vec<Value>,
    },
    /// The user's answer to a quick pick or input box: `{ selected: [index] }`, `{ value }`, or null when dismissed.
    QuickResolve {
        id: String,
        result: Value,
    },
    Shutdown,
}

/// A (line, UTF-16 column) span of a document.
pub type LangRange = ((usize, usize), (usize, usize));

#[derive(Debug, Clone, PartialEq)]
pub struct CompletionItem {
    pub label: String,
    pub kind: u32,
    pub detail: String,
    pub documentation: String,
    pub insert_text: String,
    /// Where the cursor lands inside `insert_text`, in UTF-16 units.
    pub cursor: Option<usize>,
    /// Snippet tabstops in visit order as UTF-16 ranges of `insert_text`; the last one is where the snippet ends.
    pub stops: Vec<(usize, usize)>,
    pub filter_text: String,
    pub sort_text: String,
    pub range: Option<LangRange>,
    pub additional: Vec<(LangRange, String)>,
    pub preselect: bool,
    pub deprecated: bool,
}

#[derive(Debug)]
pub enum LangEvent {
    /// Markdown blocks from every provider that answered; empty when nobody had anything to say.
    Hover {
        id: u64,
        contents: Vec<String>,
    },
    Completions {
        id: u64,
        items: Vec<CompletionItem>,
        incomplete: bool,
    },
    Definition {
        id: u64,
        locations: Vec<Location>,
    },
    /// The outcome of resolving a custom editor into the webview `handle`.
    CustomOpened {
        handle: String,
        error: Option<String>,
        writable: bool,
    },
    /// Text edits an extension applied to files with `workspace.applyEdit`.
    ApplyEdit {
        files: Vec<FileEdit>,
    },
    /// What the extension did to a custom editor's webview.
    Webview {
        handle: String,
        change: WebviewChange,
    },
    /// A status bar item an extension created, changed or hid.
    StatusItem(StatusItem),
    StatusDispose {
        id: String,
    },
    /// A quick pick or input box an extension wants shown.
    QuickShow(QuickInput),
    QuickHide {
        id: String,
    },
    /// An error or information message from an extension.
    Message(String),
    /// What a decoration type now draws on one file.
    Decorations(crate::views::decorations::DecorationSet),
    DecorationsClear {
        key: String,
    },
    /// What one collection of an extension reports for one file.
    Diagnostics {
        owner: String,
        path: PathBuf,
        items: Vec<syntax::Diagnostic>,
    },
    DiagnosticsClear {
        owner: String,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub struct StatusItem {
    pub id: String,
    pub visible: bool,
    pub text: String,
    pub tooltip: Option<String>,
    pub command: Option<String>,
    pub args: Vec<Value>,
    pub priority: i64,
    pub alignment_left: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct QuickItem {
    pub label: String,
    pub description: Option<String>,
    pub detail: Option<String>,
    pub picked: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct QuickInput {
    pub id: String,
    pub input: bool,
    pub title: Option<String>,
    pub placeholder: Option<String>,
    pub prompt: Option<String>,
    pub value: String,
    pub error: Option<String>,
    pub multi: bool,
    pub items: Vec<QuickItem>,
}

fn quick_input(params: &Value) -> Option<QuickInput> {
    let text = |k: &str| params[k].as_str().map(str::to_owned);
    Some(QuickInput {
        id: text("id")?,
        input: params["kind"].as_str() == Some("input"),
        title: text("title"),
        placeholder: text("placeholder"),
        prompt: text("prompt"),
        value: text("value").unwrap_or_default(),
        error: text("error"),
        multi: params["multi"].as_bool() == Some(true),
        items: params["items"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|i| {
                        Some(QuickItem {
                            label: i["label"].as_str()?.to_owned(),
                            description: i["description"].as_str().map(str::to_owned),
                            detail: i["detail"].as_str().map(str::to_owned),
                            picked: i["picked"].as_bool() == Some(true),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default(),
    })
}

#[derive(Debug)]
pub struct FileEdit {
    pub path: PathBuf,
    pub edits: Vec<(LangRange, String)>,
}

#[derive(Debug)]
pub enum WebviewChange {
    Html(String),
    Roots(Vec<PathBuf>),
    Message(Value),
    Disposed,
}

/// Where a definition lives: a document URI and the span of the name.
#[derive(Debug, Clone, PartialEq)]
pub struct Location {
    pub uri: String,
    pub path: String,
    pub range: LangRange,
}

fn parse_range(v: &Value) -> Option<LangRange> {
    let n = |p: &str, k: &str| v[p][k].as_u64().map(|x| x as usize);
    Some((
        (n("start", "line")?, n("start", "character")?),
        (n("end", "line")?, n("end", "character")?),
    ))
}

fn parse_item(v: &Value) -> Option<CompletionItem> {
    let text = |k: &str| v[k].as_str().unwrap_or_default().to_owned();
    Some(CompletionItem {
        label: v["label"].as_str()?.to_owned(),
        kind: v["kind"].as_u64().unwrap_or(0) as u32,
        detail: text("detail"),
        documentation: text("documentation"),
        insert_text: text("insertText"),
        cursor: v["cursor"].as_u64().map(|c| c as usize),
        stops: v["stops"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|s| Some((s[0].as_u64()? as usize, s[1].as_u64()? as usize)))
                    .collect()
            })
            .unwrap_or_default(),
        filter_text: text("filterText"),
        sort_text: text("sortText"),
        range: parse_range(&v["range"]),
        additional: v["additionalEdits"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|e| {
                        Some((parse_range(&e["range"])?, e["newText"].as_str()?.to_owned()))
                    })
                    .collect()
            })
            .unwrap_or_default(),
        preselect: v["preselect"].as_bool().unwrap_or(false),
        deprecated: v["deprecated"].as_bool().unwrap_or(false),
    })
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

    pub fn sender(&self) -> Sender<LangCommand> {
        self.tx.clone()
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
                if let Some(event) = handle(&mut host, cmd, events)? {
                    let _ = events.send(event);
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
        }
        for n in host.take_notifications() {
            if let Some(event) = webview_event(&n.method, &n.params) {
                let _ = events.send(event);
            }
        }
    }
}

/// The change a webview notification from the host makes to a custom editor's view, for the handles this host owns.
fn webview_event(method: &str, params: &Value) -> Option<LangEvent> {
    if method == "workspace.applyEdit" {
        let files = params["files"]
            .as_array()?
            .iter()
            .filter_map(|f| {
                Some(FileEdit {
                    path: PathBuf::from(f["path"].as_str()?),
                    edits: f["edits"]
                        .as_array()?
                        .iter()
                        .filter_map(|e| {
                            Some((parse_range(&e["range"])?, e["newText"].as_str()?.to_owned()))
                        })
                        .collect(),
                })
            })
            .collect();
        return Some(LangEvent::ApplyEdit { files });
    }
    match method {
        "window.statusBarItem" => {
            return Some(LangEvent::StatusItem(StatusItem {
                id: params["id"].as_str()?.to_owned(),
                visible: params["visible"].as_bool().unwrap_or(false),
                text: params["text"].as_str().unwrap_or_default().to_owned(),
                tooltip: params["tooltip"].as_str().map(str::to_owned),
                command: params["command"].as_str().map(str::to_owned),
                args: params["arguments"].as_array().cloned().unwrap_or_default(),
                priority: params["priority"].as_i64().unwrap_or(0),
                alignment_left: params["alignment"].as_i64().unwrap_or(1) == 1,
            }));
        }
        "window.statusBarItem.dispose" => {
            return Some(LangEvent::StatusDispose {
                id: params["id"].as_str()?.to_owned(),
            });
        }
        "editor.setDecorations" => {
            return crate::views::decorations::parse_set(params).map(LangEvent::Decorations);
        }
        "diagnostics.set" => {
            let pos = |v: &Value| Some((v[0].as_u64()? as usize, v[1].as_u64()? as usize));
            let items = params["items"]
                .as_array()?
                .iter()
                .filter_map(|d| {
                    let (start, end) = (pos(&d["s"])?, pos(&d["e"])?);
                    let len = if end.0 == start.0 {
                        end.1.saturating_sub(start.1).max(1)
                    } else {
                        1000
                    };
                    let message = match (d["message"].as_str()?, d["source"].as_str()) {
                        (m, Some(s)) if !s.is_empty() => format!("{m} [{s}]"),
                        (m, _) => m.to_owned(),
                    };
                    Some(syntax::Diagnostic {
                        line: start.0,
                        col: start.1,
                        len,
                        message,
                        severity: syntax::Severity::from_lsp(d["severity"].as_u64()? + 1),
                    })
                })
                .collect();
            return Some(LangEvent::Diagnostics {
                owner: params["owner"].as_str()?.to_owned(),
                path: crate::lsp::uri_to_path(params["uri"].as_str()?)?,
                items,
            });
        }
        "diagnostics.clear" => {
            return Some(LangEvent::DiagnosticsClear {
                owner: params["owner"].as_str()?.to_owned(),
            });
        }
        "editor.clearDecorations" => {
            return Some(LangEvent::DecorationsClear {
                key: params["key"].as_str()?.to_owned(),
            });
        }
        "quickInput.show" => return quick_input(params).map(LangEvent::QuickShow),
        "quickInput.hide" => {
            return Some(LangEvent::QuickHide {
                id: params["id"].as_str()?.to_owned(),
            });
        }
        "window.showErrorMessage"
        | "window.showWarningMessage"
        | "window.showInformationMessage" => {
            return Some(LangEvent::Message(params["message"].as_str()?.to_owned()));
        }
        _ => {}
    }
    let handle = params["handle"]
        .as_str()
        .filter(|h| h.starts_with("custom-"))?;
    let change = match method {
        "webview.setHtml" => WebviewChange::Html(params["html"].as_str()?.to_owned()),
        "webview.setOptions" | "webview.panelCreated" => WebviewChange::Roots(
            params["options"]["localResourceRoots"]
                .as_array()?
                .iter()
                .filter_map(|v| v.as_str().map(PathBuf::from))
                .collect(),
        ),
        "webview.postMessage" => WebviewChange::Message(params["message"].clone()),
        "webview.disposed" => WebviewChange::Disposed,
        _ => return None,
    };
    Some(LangEvent::Webview {
        handle: handle.to_owned(),
        change,
    })
}

fn handle(
    host: &mut app::host::ExtensionHost,
    cmd: LangCommand,
    events: &Sender<LangEvent>,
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
        LangCommand::Definition {
            id,
            uri,
            line,
            character,
        } => {
            let answer = host
                .request(
                    "language.definition",
                    json!({ "uri": uri, "line": line, "character": character }),
                )
                .unwrap_or(Value::Null);
            let locations = answer["locations"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|l| {
                            Some(Location {
                                uri: l["uri"].as_str()?.to_owned(),
                                path: l["path"].as_str()?.to_owned(),
                                range: parse_range(&l["range"])?,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            return Ok(Some(LangEvent::Definition { id, locations }));
        }
        LangCommand::Complete {
            id,
            uri,
            line,
            character,
            trigger,
        } => {
            let answer = host
                .request(
                    "language.complete",
                    json!({ "uri": uri, "line": line, "character": character, "triggerCharacter": trigger }),
                )
                .unwrap_or(Value::Null);
            let items = answer["items"]
                .as_array()
                .map(|a| a.iter().filter_map(parse_item).collect())
                .unwrap_or_default();
            return Ok(Some(LangEvent::Completions {
                id,
                items,
                incomplete: answer["incomplete"].as_bool().unwrap_or(false),
            }));
        }
        LangCommand::CustomOpen {
            handle,
            uri,
            view_type,
        } => {
            let answer = host.request(
                "customEditor.open",
                json!({ "handle": handle, "viewType": view_type, "uri": uri }),
            );
            if matches!(answer, Err(app::host::HostError::Closed)) {
                return Err(app::host::HostError::Closed);
            }
            for n in host.take_notifications() {
                if let Some(event) = webview_event(&n.method, &n.params) {
                    let _ = events.send(event);
                }
            }
            let writable = answer
                .as_ref()
                .is_ok_and(|v| v["writable"].as_bool().unwrap_or(false));
            return Ok(Some(LangEvent::CustomOpened {
                handle,
                error: answer.err().map(|e| e.to_string()),
                writable,
            }));
        }
        LangCommand::CustomSave { handle } => ("customEditor.save", json!({ "handle": handle })),
        LangCommand::WebviewMessage { handle, message } => (
            "webview.message",
            json!({ "handle": handle, "message": message }),
        ),
        LangCommand::WebviewDispose { handle } => ("webview.dispose", json!({ "handle": handle })),
        LangCommand::Execute { command, args } => {
            ("commands.fire", json!({ "command": command, "args": args }))
        }
        LangCommand::QuickResolve { id, result } => {
            ("quickInput.resolve", json!({ "id": id, "result": result }))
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
        || manifest["contributes"]["customEditors"]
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
    fn extension_diagnostics_become_problems_with_severity_and_source() {
        let params = json!({
            "owner": "lint-1",
            "uri": "file:///home/me/a.txt",
            "items": [
                { "s": [1, 2], "e": [1, 6], "message": "bad word", "severity": 1, "source": "spell" },
                { "s": [3, 0], "e": [5, 1], "message": "long", "severity": 0 },
            ],
        });
        let Some(LangEvent::Diagnostics { owner, items, .. }) =
            webview_event("diagnostics.set", &params)
        else {
            panic!("not a diagnostics event");
        };
        assert_eq!(owner, "lint-1");
        assert_eq!(items[0].message, "bad word [spell]");
        assert_eq!((items[0].line, items[0].col, items[0].len), (1, 2, 4));
        assert_eq!(items[0].severity, syntax::Severity::Warning);
        assert_eq!(items[1].severity, syntax::Severity::Error);
        assert_eq!(items[1].len, 1000);
        assert!(matches!(
            webview_event("diagnostics.clear", &json!({ "owner": "lint-1" })),
            Some(LangEvent::DiagnosticsClear { .. })
        ));
    }

    #[test]
    fn completion_items_are_read_from_the_host_answer() {
        let v = json!({
            "label": "serde", "kind": 8, "insertText": "serde = \"1\"", "cursor": 11,
            "range": { "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 2 } },
            "additionalEdits": [{ "range": { "start": { "line": 1, "character": 0 }, "end": { "line": 1, "character": 0 } }, "newText": "x" }],
        });
        let item = parse_item(&v).unwrap();
        assert_eq!(item.label, "serde");
        assert_eq!(item.cursor, Some(11));
        assert_eq!(item.range, Some(((0, 0), (0, 2))));
        assert_eq!(item.additional, vec![(((1, 0), (1, 0)), "x".to_owned())]);
        assert!(parse_item(&json!({ "kind": 1 })).is_none());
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
