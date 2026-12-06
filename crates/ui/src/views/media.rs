//! Files that are looked at rather than edited: images are drawn in the tab; PDFs, video and audio get a card that
//! hands the file to the system's default program.
use std::path::PathBuf;

use gpui::{
    AnyElement, Context, IntoElement, MouseButton, MouseDownEvent, ObjectFit, SharedString, div,
    prelude::*, px, rgb,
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

impl Workbench {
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
        let root = div()
            .flex()
            .flex_col()
            .size_full()
            .items_center()
            .justify_center()
            .gap_3()
            .p_4();
        if kind == MediaKind::Image {
            return root
                .child(
                    div()
                        .flex_1()
                        .min_h_0()
                        .w_full()
                        .child(gpui::img(path).size_full().object_fit(ObjectFit::Contain)),
                )
                .child(
                    div()
                        .text_size(px(12.))
                        .text_color(rgb(theme::TEXT_DIM()))
                        .child(SharedString::from(caption)),
                )
                .into_any_element();
        }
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
    fn media_kinds_follow_the_extension() {
        assert_eq!(MediaKind::of(Path::new("a/B.PNG")), Some(MediaKind::Image));
        assert_eq!(MediaKind::of(Path::new("x.pdf")), Some(MediaKind::Pdf));
        assert_eq!(MediaKind::of(Path::new("x.mkv")), Some(MediaKind::Video));
        assert_eq!(MediaKind::of(Path::new("x.flac")), Some(MediaKind::Audio));
        assert_eq!(MediaKind::of(Path::new("x.svg")), None);
        assert_eq!(MediaKind::of(Path::new("Makefile")), None);
    }
}
