//! Files opened by an extension's custom editor: one native webview per tab, driven by the language host, shown over the
//! editor area while the tab is active.
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use gpui::{
    AnyElement, Context, IntoElement, MouseButton, MouseDownEvent, SharedString, Window, div,
    prelude::*, px, rgb,
};

use crate::custom_webview::EditorWebview;
use crate::language_host::{LangCommand, LangEvent, LanguageHost, WebviewChange};
use crate::model::{MediaKind, TabContent};
use crate::{Workbench, runtime, theme};

#[derive(Default)]
pub(crate) struct CustomState {
    sessions: HashMap<PathBuf, Session>,
    next: u64,
}

enum Phase {
    Opening,
    Ready { writable: bool },
    Failed(String),
}

struct Session {
    handle: String,
    display_name: String,
    phase: Phase,
    view: Option<EditorWebview>,
    view_failed: bool,
    pending: Vec<WebviewChange>,
}

fn uri_of(path: &Path) -> String {
    format!("file:///{}", path.to_string_lossy().replace('\\', "/"))
}

impl Workbench {
    /// Starts the language host when it is not running yet and some installed extension needs it.
    pub(crate) fn ensure_language_host(&mut self) -> bool {
        if self.hover.host.is_some() {
            return true;
        }
        let dirs = crate::language_host::eligible(
            &self.model.extensions,
            self.model.panel_extension.as_deref(),
        );
        if dirs.is_empty() {
            return false;
        }
        let workspace = self.model.folder_open.then(|| self.model.root.clone());
        self.hover.host = Some(LanguageHost::spawn(
            runtime::node(),
            runtime::host_entry(),
            workspace,
            dirs,
        ));
        true
    }

    fn custom_session_for(&mut self, path: &Path) {
        if self.custom.sessions.contains_key(path) {
            return;
        }
        let Some(spec) = crate::custom::spec_for(path) else {
            return;
        };
        self.custom.next += 1;
        let handle = format!("custom-{}", self.custom.next);
        let phase = if self.ensure_language_host() {
            self.hover_forward(LangCommand::CustomOpen {
                handle: handle.clone(),
                uri: uri_of(path),
                view_type: spec.view_type.clone(),
            });
            Phase::Opening
        } else {
            Phase::Failed("The extension host is not available.".into())
        };
        self.custom.sessions.insert(
            path.to_path_buf(),
            Session {
                handle,
                display_name: spec.display_name,
                phase,
                view: None,
                view_failed: false,
                pending: Vec::new(),
            },
        );
    }

    /// Opens the editor of the active custom tab, shows its view over the editor area and hides the others; the views
    /// of closed tabs go away with their editors.
    pub(crate) fn sync_custom_editors(&mut self, overlay_open: bool) {
        let custom_tabs: Vec<PathBuf> = self
            .model
            .tabs
            .iter()
            .filter(|t| matches!(t.content, TabContent::Media(MediaKind::Custom)))
            .map(|t| t.path.clone())
            .collect();
        let gone: Vec<PathBuf> = self
            .custom
            .sessions
            .keys()
            .filter(|p| !custom_tabs.contains(p))
            .cloned()
            .collect();
        for path in gone {
            if let Some(s) = self.custom.sessions.remove(&path) {
                self.hover_forward(LangCommand::WebviewDispose { handle: s.handle });
            }
        }
        let active = self.model.active().and_then(|t| match t.content {
            TabContent::Media(MediaKind::Custom) => Some(t.path.clone()),
            _ => None,
        });
        if let Some(path) = &active {
            self.custom_session_for(path);
        }
        let visible =
            !overlay_open && !(self.model.layout.panel && self.model.layout.panel_maximized);
        let bounds = self.webview_bounds.get().map(|b| {
            (
                f32::from(b.origin.x) as i32,
                f32::from(b.origin.y) as i32,
                f32::from(b.size.width) as i32,
                f32::from(b.size.height) as i32,
            )
        });
        for (path, session) in &mut self.custom.sessions {
            let shown = visible && active.as_ref() == Some(path);
            let Some(view) = session.view.as_mut() else {
                continue;
            };
            Self::apply_changes(view, &mut session.pending);
            match bounds {
                Some(area) if shown && view.has_page() => view.show(area),
                _ => view.hide(),
            }
        }
    }

    /// Creates the view of the active custom tab. A view cannot be created while a frame is drawn: the engine runs the
    /// message loop to start up, and the timer that pumps the app would find the window busy and stop for good.
    pub(crate) fn create_custom_views(&mut self, window: &Window) {
        let Some(path) = self.model.active().and_then(|t| match t.content {
            TabContent::Media(MediaKind::Custom) => Some(t.path.clone()),
            _ => None,
        }) else {
            return;
        };
        self.custom_session_for(&path);
        let Some(tx) = self.hover.host.as_ref().map(LanguageHost::sender) else {
            return;
        };
        let Some(session) = self.custom.sessions.get_mut(&path) else {
            return;
        };
        if session.view.is_some() || session.view_failed {
            return;
        }
        match EditorWebview::new(window, session.handle.clone(), tx) {
            Ok(v) => session.view = Some(v),
            Err(e) => {
                eprintln!("custom editor view unavailable: {e}");
                session.view_failed = true;
            }
        }
    }

    fn apply_changes(view: &mut EditorWebview, pending: &mut Vec<WebviewChange>) {
        for change in pending.drain(..) {
            match change {
                WebviewChange::Roots(roots) => view.set_roots(roots),
                WebviewChange::Html(html) => view.set_html(html),
                WebviewChange::Message(m) => view.post(m),
                WebviewChange::Disposed => {}
            }
        }
        view.deliver();
    }

    /// Delivers what extensions send to their custom editors. Returns whether anything changed on screen.
    pub(crate) fn pump_custom_event(&mut self, event: LangEvent) -> bool {
        match event {
            LangEvent::CustomOpened {
                handle,
                error,
                writable,
            } => {
                let Some(s) = self.custom_by_handle(&handle) else {
                    return false;
                };
                s.phase = match error {
                    Some(e) => Phase::Failed(e),
                    None => Phase::Ready { writable },
                };
                true
            }
            LangEvent::Webview { handle, change } => {
                let Some(s) = self.custom_by_handle(&handle) else {
                    return false;
                };
                if matches!(change, WebviewChange::Disposed) {
                    s.phase = Phase::Failed("The editor was closed by its extension.".into());
                    if let Some(v) = s.view.as_mut() {
                        v.hide();
                    }
                    return true;
                }
                match s.view.as_mut() {
                    Some(view) => {
                        let mut one = vec![change];
                        Self::apply_changes(view, &mut one);
                    }
                    None => s.pending.push(change),
                }
                false
            }
            _ => false,
        }
    }

    /// Keeps messages flowing to pages that finished loading since the last tick.
    pub(crate) fn pump_custom_views(&mut self) {
        for s in self.custom.sessions.values_mut() {
            if let Some(v) = s.view.as_mut() {
                v.deliver();
            }
        }
    }

    fn custom_by_handle(&mut self, handle: &str) -> Option<&mut Session> {
        self.custom
            .sessions
            .values_mut()
            .find(|s| s.handle == handle)
    }

    /// Saves the active custom editor when its extension can; returns whether it handled the save.
    pub(crate) fn custom_save(&mut self) -> bool {
        let Some(tab) = self.model.active() else {
            return false;
        };
        if !matches!(tab.content, TabContent::Media(MediaKind::Custom)) {
            return false;
        }
        let Some(s) = self.custom.sessions.get(&tab.path) else {
            return false;
        };
        if !matches!(s.phase, Phase::Ready { writable: true }) {
            return false;
        }
        let handle = s.handle.clone();
        self.hover_forward(LangCommand::CustomSave { handle });
        true
    }

    /// The card behind the view: shown while the editor opens, and when it could not open.
    pub(crate) fn custom_card(&self, path: PathBuf, cx: &mut Context<Self>) -> AnyElement {
        let session = self.custom.sessions.get(&path);
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let (title, detail, failed) = match session.map(|s| &s.phase) {
            Some(Phase::Failed(e)) => (format!("{name} could not be opened"), e.clone(), true),
            Some(Phase::Ready { .. }) | Some(Phase::Opening) | None => {
                let by = session.map_or(String::new(), |s| s.display_name.clone());
                (format!("Opening {name}"), by, false)
            }
        };
        let mut card = div()
            .flex()
            .flex_col()
            .size_full()
            .items_center()
            .justify_center()
            .gap_3()
            .p_4()
            .child(
                div()
                    .text_size(px(16.))
                    .text_color(rgb(theme::TEXT()))
                    .child(SharedString::from(title)),
            )
            .child(
                div()
                    .max_w(px(560.))
                    .text_size(px(12.))
                    .text_color(rgb(theme::TEXT_DIM()))
                    .child(SharedString::from(detail)),
            );
        if failed {
            card = card.child(
                div()
                    .px_4()
                    .py(px(6.))
                    .rounded_md()
                    .bg(rgb(theme::SELECTED()))
                    .hover(|d| d.bg(rgb(theme::HOVER_STRONG())))
                    .cursor_pointer()
                    .text_color(rgb(theme::TEXT()))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _: &MouseDownEvent, _w, cx| {
                            this.open_custom_as_text(&path);
                            cx.stop_propagation();
                            cx.notify();
                        }),
                    )
                    .child("Open as text"),
            );
        }
        card.into_any_element()
    }

    fn open_custom_as_text(&mut self, path: &Path) {
        crate::custom::bypass(path);
        if let Some(i) = self.model.tabs.iter().position(|t| t.path == path) {
            self.model.close_tab(i);
        }
        self.model.open_file(path);
    }
}
