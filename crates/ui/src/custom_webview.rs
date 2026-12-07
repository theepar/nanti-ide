//! The webview of one custom editor: the page an extension sets for a file, served like a panel's, with the messages
//! of the page sent to the language host and the extension's replies delivered once the page has loaded.
use std::borrow::Cow;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};

use gpui::Window;
use serde_json::Value;
use wry::dpi::{LogicalPosition, LogicalSize};
use wry::http::Response;
use wry::{NewWindowResponse, Rect, WebView, WebViewBuilder, WebViewBuilderExtWindows};

use crate::language_host::LangCommand;
use crate::panel::{INIT_SCRIPT, THEME_CSS, js_literal};
use crate::resource::{ORIGIN, ResourceState, serve};

type Area = (i32, i32, i32, i32);

pub struct EditorWebview {
    webview: WebView,
    state: Arc<Mutex<ResourceState>>,
    loaded: Arc<AtomicBool>,
    html_version: u64,
    queued: Vec<Value>,
    area: Option<Area>,
    shown: bool,
}

impl EditorWebview {
    pub fn new(
        window: &Window,
        handle: String,
        to_host: Sender<LangCommand>,
    ) -> Result<Self, wry::Error> {
        let state = Arc::new(Mutex::new(ResourceState::default()));
        let loaded = Arc::new(AtomicBool::new(false));
        let protocol_state = state.clone();
        let load_flag = loaded.clone();
        let webview = WebViewBuilder::new()
            .with_https_scheme(true)
            .with_initialization_script(INIT_SCRIPT.replace("__THEME_CSS__", THEME_CSS))
            .with_background_color((30, 30, 30, 255))
            .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
            .with_custom_protocol("nanti-resource".into(), move |_id, request| {
                let served = serve(&protocol_state.lock().unwrap(), request.uri().path());
                Response::builder()
                    .status(served.status)
                    .header("Content-Type", served.mime)
                    .header("Cache-Control", "no-store")
                    .body(Cow::Owned(served.body))
                    .unwrap()
            })
            .with_on_page_load_handler(move |event, _url| {
                if matches!(event, wry::PageLoadEvent::Finished) {
                    load_flag.store(true, Ordering::SeqCst);
                }
            })
            .with_ipc_handler(move |req| {
                if let Ok(v) = serde_json::from_str::<Value>(req.body())
                    && v["type"] == "message"
                {
                    let _ = to_host.send(LangCommand::WebviewMessage {
                        handle: handle.clone(),
                        message: v["message"].clone(),
                    });
                }
            })
            .with_bounds(Rect {
                position: LogicalPosition::new(0, 0).into(),
                size: LogicalSize::new(1, 1).into(),
            })
            .build_as_child(window)?;
        let _ = webview.set_visible(false);
        Ok(Self {
            webview,
            state,
            loaded,
            html_version: 0,
            queued: Vec::new(),
            area: None,
            shown: false,
        })
    }

    pub fn set_roots(&mut self, roots: Vec<PathBuf>) {
        self.state.lock().unwrap().roots = roots;
    }

    pub fn set_html(&mut self, html: String) {
        self.state.lock().unwrap().html = html;
        self.html_version += 1;
        self.loaded.store(false, Ordering::SeqCst);
        let _ = self
            .webview
            .load_url(&format!("{ORIGIN}/html?v={}", self.html_version));
    }

    pub fn post(&mut self, message: Value) {
        self.queued.push(message);
    }

    /// Hands the queued messages to the page once it has loaded.
    pub fn deliver(&mut self) {
        if self.queued.is_empty() || !self.loaded.load(Ordering::SeqCst) {
            return;
        }
        let batch = self
            .queued
            .drain(..)
            .map(|m| js_literal(&m))
            .collect::<Vec<_>>()
            .join(",");
        let _ = self
            .webview
            .evaluate_script(&format!("window.__nantiDeliverBatch([{batch}])"));
    }

    pub fn has_page(&self) -> bool {
        self.html_version > 0
    }

    pub fn show(&mut self, area: Area) {
        let area = (area.0, area.1, area.2.max(1), area.3.max(1));
        if self.area != Some(area) {
            self.area = Some(area);
            let _ = self.webview.set_bounds(Rect {
                position: LogicalPosition::new(area.0, area.1).into(),
                size: LogicalSize::new(area.2, area.3).into(),
            });
        }
        if !self.shown {
            let _ = self.webview.set_visible(true);
            self.shown = true;
        }
    }

    /// Hides the view but keeps its page, so the editor is as the user left it when its tab comes back.
    pub fn hide(&mut self) {
        if !self.shown {
            return;
        }
        self.shown = false;
        let _ = self.webview.set_visible(false);
        let _ = self.webview.focus_parent();
    }
}
