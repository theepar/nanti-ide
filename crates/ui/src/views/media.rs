//! Files that are looked at rather than edited: images are drawn in the tab; PDFs, video and audio get a card that
//! hands the file to the system's default program.
use std::path::PathBuf;

use gpui::{
    AnyElement, Context, IntoElement, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent,
    ObjectFit, ScrollWheelEvent, SharedString, Window, div, prelude::*, px, rgb,
};

use crate::Workbench;
use crate::model::MediaKind;
use crate::theme;

pub(crate) fn size_label(bytes: u64) -> String {
    const UNITS: [&str; 4] = ["B", "KB", "MB", "GB"];
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{bytes} B")
    } else {
        format!("{value:.1} {}", UNITS[unit])
    }
}

const MAX_ZOOM: f32 = 32.0;

type Pair = (f32, f32);

/// How an image is shown: `zoom` 1 fits it in the area, `pan` moves it from the centre, in pixels.
#[derive(Default)]
pub(crate) struct ImageView {
    path: PathBuf,
    zoom: f32,
    pan: Pair,
    drag: Option<(Pair, Pair)>,
}

impl ImageView {
    fn zoom(&self) -> f32 {
        self.zoom.max(1.0)
    }

    fn reset(&mut self, path: PathBuf) {
        *self = Self {
            path,
            zoom: 1.0,
            ..Self::default()
        };
    }
}

/// The pan that keeps the image point under `pointer` (relative to the area's top left) in place when the zoom of an
/// area of `size` goes from `zoom` to `next`.
fn pan_for_zoom(size: Pair, pointer: Pair, pan: Pair, zoom: f32, next: f32) -> Pair {
    let ratio = next / zoom;
    let axis = |extent: f32, p: f32, pan: f32| {
        let centre = extent / 2.0;
        p - centre - (p - centre - pan) * ratio
    };
    (
        axis(size.0, pointer.0, pan.0),
        axis(size.1, pointer.1, pan.1),
    )
}

/// Keeps the zoomed image from being dragged out of the area altogether.
fn clamp_pan(size: Pair, zoom: f32, pan: Pair) -> Pair {
    let limit = |extent: f32| extent * (zoom - 1.0) / 2.0;
    (
        pan.0.clamp(-limit(size.0), limit(size.0)),
        pan.1.clamp(-limit(size.1), limit(size.1)),
    )
}

impl Workbench {
    fn image_area(&self) -> Option<(Pair, Pair)> {
        let b = self.webview_bounds.get()?;
        Some((
            (f32::from(b.size.width), f32::from(b.size.height)),
            (f32::from(b.origin.x), f32::from(b.origin.y)),
        ))
    }

    fn image_wheel(&mut self, ev: &ScrollWheelEvent, path: &PathBuf) {
        let Some((size, origin)) = self.image_area() else {
            return;
        };
        if self.image_view.path != *path {
            self.image_view.reset(path.clone());
        }
        let view = &mut self.image_view;
        let dy = f32::from(ev.delta.pixel_delta(px(20.)).y);
        let zoom = view.zoom();
        let next = (zoom * (dy * 0.0025).exp()).clamp(1.0, MAX_ZOOM);
        let pointer = (
            f32::from(ev.position.x) - origin.0,
            f32::from(ev.position.y) - origin.1,
        );
        let pan = pan_for_zoom(size, pointer, view.pan, zoom, next);
        view.zoom = next;
        view.pan = clamp_pan(size, next, pan);
    }

    fn image_drag(&mut self, ev: &MouseMoveEvent) {
        let Some(((sx, sy), (px0, py0))) = self.image_view.drag else {
            return;
        };
        if ev.pressed_button != Some(MouseButton::Left) {
            self.image_view.drag = None;
            return;
        }
        let Some((size, _)) = self.image_area() else {
            return;
        };
        let pan = (
            px0 + f32::from(ev.position.x) - sx,
            py0 + f32::from(ev.position.y) - sy,
        );
        self.image_view.pan = clamp_pan(size, self.image_view.zoom(), pan);
    }

    /// An image that the wheel zooms around the pointer, a drag pans and a double click fits again.
    fn image_element(&self, path: PathBuf, caption: String, cx: &mut Context<Self>) -> AnyElement {
        let current = self.image_view.path == path;
        let zoom = if current { self.image_view.zoom() } else { 1.0 };
        let pan = if current {
            self.image_view.pan
        } else {
            (0.0, 0.0)
        };
        let area = div()
            .id("image-view")
            .relative()
            .size_full()
            .overflow_hidden()
            .on_scroll_wheel(cx.listener({
                let path = path.clone();
                move |this, ev: &ScrollWheelEvent, _w, cx| {
                    this.image_wheel(ev, &path);
                    cx.stop_propagation();
                    cx.notify();
                }
            }))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener({
                    let path = path.clone();
                    move |this, ev: &MouseDownEvent, _w, cx| {
                        if this.image_view.path != path || ev.click_count >= 2 {
                            this.image_view.reset(path.clone());
                        } else {
                            let at = (f32::from(ev.position.x), f32::from(ev.position.y));
                            this.image_view.drag = Some((at, this.image_view.pan));
                        }
                        cx.stop_propagation();
                        cx.notify();
                    }
                }),
            )
            .on_mouse_move(cx.listener(|this, ev: &MouseMoveEvent, _w, cx| {
                if this.image_view.drag.is_some() {
                    this.image_drag(ev);
                    cx.notify();
                }
            }))
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(|this, _: &MouseUpEvent, _w, _cx| this.image_view.drag = None),
            );
        let frame = match self.image_area() {
            Some(((w, h), _)) => div()
                .absolute()
                .left(px((w - w * zoom) / 2.0 + pan.0))
                .top(px((h - h * zoom) / 2.0 + pan.1))
                .w(px(w * zoom))
                .h(px(h * zoom)),
            None => div().absolute().size_full(),
        };
        let caption = if zoom > 1.0 {
            format!("{caption}  ·  {:.0}%", zoom * 100.0)
        } else {
            caption
        };
        area.child(frame.child(gpui::img(path).size_full().object_fit(ObjectFit::Contain)))
            .child(
                div()
                    .absolute()
                    .bottom(px(8.))
                    .left_0()
                    .w_full()
                    .flex()
                    .justify_center()
                    .child(
                        div()
                            .px_2()
                            .rounded_md()
                            .bg(rgb(theme::MENU_BG()))
                            .text_size(px(12.))
                            .text_color(rgb(theme::TEXT_DIM()))
                            .child(SharedString::from(caption)),
                    ),
            )
            .into_any_element()
    }

    /// Shows the playback view over the editor area while a PDF, video or audio tab is active, and hides it otherwise.
    /// When the view cannot be created the card with "Open with default app" stays visible.
    /// Creates the playback view when a PDF, video or audio tab is active. Not done while drawing a frame: starting the
    /// engine runs the message loop, and the timer that pumps the app would find the window busy and stop for good.
    pub(crate) fn ensure_media_view(&mut self, window: &Window) {
        let wanted = matches!(
            self.model.active().map(|t| &t.content),
            Some(crate::model::TabContent::Media(k))
                if !matches!(*k, MediaKind::Image | MediaKind::Custom)
        );
        if wanted && self.media.is_none() && !self.media_failed {
            match crate::media_webview::MediaWebview::new(window) {
                Ok(m) => self.media = Some(m),
                Err(e) => {
                    eprintln!("media view unavailable: {e}");
                    self.media_failed = true;
                }
            }
        }
    }

    pub(crate) fn sync_media_webview(&mut self, overlay_open: bool) {
        let wanted = !overlay_open
            && !(self.model.layout.panel && self.model.layout.panel_maximized)
            && matches!(
                self.model.active().map(|t| &t.content),
                Some(crate::model::TabContent::Media(k)) if !matches!(*k, MediaKind::Image | MediaKind::Custom)
            );
        let target = wanted
            .then(|| self.webview_bounds.get())
            .flatten()
            .zip(self.model.active().map(|t| t.path.clone()));
        let Some((bounds, path)) = target else {
            if let Some(m) = self.media.as_mut() {
                m.hide();
            }
            return;
        };
        if let Some(m) = self.media.as_mut() {
            m.show(
                &path,
                (
                    f32::from(bounds.origin.x) as i32,
                    f32::from(bounds.origin.y) as i32,
                    f32::from(bounds.size.width) as i32,
                    f32::from(bounds.size.height) as i32,
                ),
            );
        }
    }

    pub(crate) fn media_view(
        &self,
        kind: MediaKind,
        path: PathBuf,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let size = std::fs::metadata(&path)
            .map(|m| size_label(m.len()))
            .unwrap_or_default();
        let caption = format!("{name}  ·  {size}");
        if kind == MediaKind::Image {
            return self.image_element(path, caption, cx);
        }
        if kind == MediaKind::Custom {
            return self.custom_card(path, cx);
        }
        let root = div()
            .flex()
            .flex_col()
            .size_full()
            .items_center()
            .justify_center()
            .gap_3()
            .p_4();
        root.child(
            div()
                .text_size(px(16.))
                .text_color(rgb(theme::TEXT()))
                .child(kind.label()),
        )
        .child(
            div()
                .text_size(px(12.))
                .text_color(rgb(theme::TEXT_DIM()))
                .child(SharedString::from(caption)),
        )
        .child(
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
                    cx.listener(move |_, _: &MouseDownEvent, _w, cx| {
                        crate::ops::open_with_default(&path);
                        cx.stop_propagation();
                    }),
                )
                .child("Open with default app"),
        )
        .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn sizes_are_shown_in_the_largest_fitting_unit() {
        assert_eq!(size_label(0), "0 B");
        assert_eq!(size_label(1023), "1023 B");
        assert_eq!(size_label(1536), "1.5 KB");
        assert_eq!(size_label(5 * 1024 * 1024), "5.0 MB");
    }

    #[test]
    fn zooming_keeps_the_point_under_the_pointer() {
        let size = (800.0, 600.0);
        let pan = pan_for_zoom(size, (600.0, 300.0), (0.0, 0.0), 1.0, 2.0);
        assert_eq!(pan, (-200.0, 0.0));
        let back = pan_for_zoom(size, (600.0, 300.0), pan, 2.0, 1.0);
        assert_eq!(back, (0.0, 0.0));
        let centre = pan_for_zoom(size, (400.0, 300.0), (0.0, 0.0), 1.0, 4.0);
        assert_eq!(centre, (0.0, 0.0));
    }

    #[test]
    fn the_pan_stays_inside_the_zoomed_image() {
        assert_eq!(clamp_pan((800.0, 600.0), 1.0, (50.0, -50.0)), (0.0, 0.0));
        assert_eq!(
            clamp_pan((800.0, 600.0), 2.0, (900.0, -100.0)),
            (400.0, -100.0)
        );
    }

    #[test]
    fn media_kinds_follow_the_extension() {
        assert_eq!(MediaKind::of(Path::new("a/B.PNG")), Some(MediaKind::Image));
        assert_eq!(MediaKind::of(Path::new("x.pdf")), Some(MediaKind::Pdf));
        assert_eq!(MediaKind::of(Path::new("x.mkv")), Some(MediaKind::Video));
        assert_eq!(MediaKind::of(Path::new("x.flac")), Some(MediaKind::Audio));
        assert_eq!(MediaKind::of(Path::new("x.svg")), None);
        assert_eq!(MediaKind::of(Path::new("Makefile")), None);
    }
}
