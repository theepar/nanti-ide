//! A native webview that plays PDFs, video and audio inside the editor area: the system's web engine already has the
//! viewers, so the file is simply opened as a `file:` page. It is a separate view from the extension panel's.
use std::path::{Path, PathBuf};

use gpui::Window;
use wry::dpi::{LogicalPosition, LogicalSize};
use wry::{NewWindowResponse, Rect, WebView, WebViewBuilder};

type Area = (i32, i32, i32, i32);

pub struct MediaWebview {
    webview: WebView,
    path: Option<PathBuf>,
    area: Option<Area>,
    shown: bool,
}

/// `file:` URL of a local path, with everything outside the unreserved set escaped.
pub fn file_url(path: &Path) -> String {
    let text = path.to_string_lossy();
    let text = text
        .strip_prefix(r"\\?\")
        .unwrap_or(&text)
        .replace('\\', "/");
    let mut url = String::from("file:///");
    for b in text.trim_start_matches('/').bytes() {
        if b.is_ascii_alphanumeric() || b"-._~/:".contains(&b) {
            url.push(b as char);
        } else {
            url.push_str(&format!("%{b:02X}"));
        }
    }
    url
}

impl MediaWebview {
    pub fn new(window: &Window) -> Result<Self, wry::Error> {
        let webview = WebViewBuilder::new()
            .with_background_color((30, 30, 30, 255))
            .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
            .with_bounds(Rect {
                position: LogicalPosition::new(0, 0).into(),
                size: LogicalSize::new(1, 1).into(),
            })
            .build_as_child(window)?;
        let _ = webview.set_visible(false);
        Ok(Self {
            webview,
            path: None,
            area: None,
            shown: false,
        })
    }

    pub fn show(&mut self, path: &Path, area: Area) {
        if self.path.as_deref() != Some(path) {
            let _ = self.webview.load_url(&file_url(path));
            self.path = Some(path.to_path_buf());
        }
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

    /// Hides the view and unloads the page, so a video does not keep playing behind another tab.
    pub fn hide(&mut self) {
        if !self.shown {
            return;
        }
        self.shown = false;
        let _ = self.webview.set_visible(false);
        let _ = self.webview.load_url("about:blank");
        let _ = self.webview.focus_parent();
        self.path = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_paths_become_escaped_file_urls() {
        assert_eq!(
            file_url(Path::new(r"D:\My Docs\a&b#1.pdf")),
            "file:///D:/My%20Docs/a%26b%231.pdf"
        );
        assert_eq!(
            file_url(Path::new(r"\\?\C:\v\clip.mp4")),
            "file:///C:/v/clip.mp4"
        );
        assert_eq!(
            file_url(Path::new("/home/u/é.mp3")),
            "file:///home/u/%C3%A9.mp3"
        );
    }
}
