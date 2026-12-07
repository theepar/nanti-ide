//! Completion in the editor: suggestions from the completion providers of installed extensions, shown in a popup
//! under the caret while typing or on Ctrl+Space.
use std::path::PathBuf;
use std::time::{Duration, Instant};

use editor_core::Editor;
use gpui::{
    AnyElement, Context, IntoElement, MouseButton, MouseDownEvent, SharedString, Window, div,
    prelude::*, px, rgb,
};

use crate::language_host::{CompletionItem, LangCommand};
use crate::model::TabContent;
use crate::{EDITOR_PAD_Y, FONT_FAMILY, GUTTER_WIDTH, LINE_HEIGHT, Workbench, theme, views};

const TYPING_DELAY: Duration = Duration::from_millis(90);
const TRIGGERS: &str = ".:<>/\"'@#";
const VISIBLE_ROWS: usize = 10;
const MAX_SHOWN: usize = 200;
const POPUP_WIDTH: f32 = 440.0;
const ROW_HEIGHT: f32 = 22.0;

#[derive(Default)]
pub(crate) struct CompletionState {
    seen: Option<Seen>,
    request: u64,
    pending: Option<Pending>,
    /// The document line the last request was sent for.
    asked: Option<(PathBuf, usize)>,
    open: Option<Open>,
    snippet: Option<Snippet>,
}

/// An inserted snippet whose tabstops Tab and Shift+Tab walk through.
struct Snippet {
    path: PathBuf,
    /// Char ranges of the tabstops in visit order; the last one is where the snippet ends.
    stops: Vec<(usize, usize)>,
    current: usize,
    version: u64,
    len: usize,
}

struct Seen {
    path: PathBuf,
    version: u64,
    cursor: usize,
}

struct Pending {
    due: Instant,
    trigger: Option<char>,
}

struct Open {
    line: usize,
    /// The column where the word being completed starts.
    col: usize,
    prefix: String,
    items: Vec<CompletionItem>,
    shown: Vec<usize>,
    selected: usize,
    top: usize,
    incomplete: bool,
}

struct Ctx {
    path: PathBuf,
    uri: String,
    version: u64,
    cursor: usize,
    line: usize,
    col: usize,
    text: String,
}

fn is_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

fn word_start(line: &str, col: usize) -> usize {
    let chars: Vec<char> = line.chars().collect();
    let mut start = col.min(chars.len());
    while start > 0 && is_word(chars[start - 1]) {
        start -= 1;
    }
    start
}

fn prefix_of(line: &str, start: usize, col: usize) -> String {
    line.chars()
        .skip(start)
        .take(col.saturating_sub(start))
        .collect()
}

/// The char column of the line that holds `utf16` UTF-16 units before it.
fn utf16_to_col(line: &str, utf16: usize) -> usize {
    let mut units = 0;
    for (col, c) in line.chars().enumerate() {
        if units >= utf16 {
            return col;
        }
        units += c.len_utf16();
    }
    line.chars().count()
}

fn chars_in_utf16(text: &str, utf16: usize) -> usize {
    let mut units = 0;
    for (n, c) in text.chars().enumerate() {
        if units >= utf16 {
            return n;
        }
        units += c.len_utf16();
    }
    text.chars().count()
}

fn is_subsequence(haystack: &str, needle: &str) -> bool {
    let mut it = haystack.chars();
    needle.chars().all(|n| it.any(|h| h == n))
}

/// The items that match what was typed, best first: prefix matches, then substrings, then scattered letters.
fn filter(items: &[CompletionItem], prefix: &str) -> Vec<usize> {
    let p = prefix.to_lowercase();
    let key = |i: usize| {
        let it = &items[i];
        let sort = if it.sort_text.is_empty() {
            &it.label
        } else {
            &it.sort_text
        };
        (sort.to_lowercase(), it.label.to_lowercase())
    };
    let mut scored: Vec<(u8, usize)> = items
        .iter()
        .enumerate()
        .filter_map(|(i, it)| {
            let text = if it.filter_text.is_empty() {
                &it.label
            } else {
                &it.filter_text
            }
            .to_lowercase();
            let rank = if p.is_empty() || text.starts_with(&p) {
                0
            } else if text.contains(&p) {
                1
            } else if is_subsequence(&text, &p) {
                2
            } else {
                return None;
            };
            Some((rank, i))
        })
        .collect();
    scored.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| key(a.1).cmp(&key(b.1))));
    scored.truncate(MAX_SHOWN);
    scored.into_iter().map(|(_, i)| i).collect()
}

/// Puts the item into the document: the main edit replaces the typed word (or the item's own range), the extra edits
/// (imports and the like) go where the provider said, and the cursor lands where the snippet put it. A snippet with
/// tabstops selects the first one and returns all of them as char ranges.
fn apply(e: &mut Editor, item: &CompletionItem, word_start: usize) -> Vec<(usize, usize)> {
    let buf = e.buffer();
    let at = |line: usize, utf16: usize| {
        let line = line.min(buf.len_lines().saturating_sub(1));
        buf.line_start(line) + utf16_to_col(&buf.line_text(line), utf16)
    };
    let cursor = e.cursor();
    let (start, end) = match item.range {
        Some(((sl, sc), (el, ec))) => {
            let start = at(sl, sc).min(cursor);
            (start, at(el, ec).max(cursor))
        }
        None => (word_start.min(cursor), cursor),
    };
    let mut edits: Vec<(usize, usize, String)> = item
        .additional
        .iter()
        .map(|(((sl, sc), (el, ec)), text)| (at(*sl, *sc), at(*el, *ec), text.clone()))
        .collect();
    let shift: isize = edits
        .iter()
        .filter(|(s, ..)| *s < start)
        .map(|(s, en, t)| t.chars().count() as isize - (en - s) as isize)
        .sum();
    edits.push((start, end, item.insert_text.clone()));
    edits.sort_by_key(|a| std::cmp::Reverse(a.0));
    for (s, en, text) in edits {
        e.select_range(s..en);
        if text.is_empty() {
            if s != en {
                e.backspace();
            }
        } else {
            e.insert(&text);
        }
    }
    let inside = item.cursor.map_or(item.insert_text.chars().count(), |u| {
        chars_in_utf16(&item.insert_text, u)
    });
    let base = (start as isize + shift) as usize;
    let stops: Vec<(usize, usize)> = item
        .stops
        .iter()
        .map(|&(s, en)| {
            (
                base + chars_in_utf16(&item.insert_text, s),
                base + chars_in_utf16(&item.insert_text, en),
            )
        })
        .collect();
    if stops.len() >= 2 {
        e.select_range(stops[0].0..stops[0].1);
        return stops;
    }
    e.set_cursor(base + inside, false);
    Vec::new()
}

/// The tabstops after an edit of `delta` chars inside the current one: its end grows, the ones behind it move.
fn shift_stops(stops: &mut [(usize, usize)], current: usize, delta: isize) {
    let (start, end) = stops[current];
    let moved = |p: usize| (p as isize + delta).max(0) as usize;
    for (n, stop) in stops.iter_mut().enumerate() {
        if n == current {
            stop.1 = moved(end).max(start);
        } else if stop.0 >= end {
            *stop = (moved(stop.0), moved(stop.1));
        }
    }
}

/// Applies edits given as (line, UTF-16 column) ranges of the text as it was before any of them.
pub(crate) fn apply_text_edits(
    e: &mut Editor,
    edits: &[(crate::language_host::LangRange, String)],
) {
    let buf = e.buffer();
    let at = |line: usize, utf16: usize| {
        let line = line.min(buf.len_lines().saturating_sub(1));
        buf.line_start(line) + utf16_to_col(&buf.line_text(line), utf16)
    };
    let mut spans: Vec<(usize, usize, &str)> = edits
        .iter()
        .map(|(((sl, sc), (el, ec)), text)| (at(*sl, *sc), at(*el, *ec), text.as_str()))
        .collect();
    spans.sort_by_key(|s| std::cmp::Reverse((s.0, s.1)));
    for (start, end, text) in spans {
        e.select_range(start..end.max(start));
        if text.is_empty() {
            if start != end {
                e.backspace();
            }
        } else {
            e.insert(text);
        }
    }
}

fn kind_letter(kind: u32) -> &'static str {
    match kind {
        1 => "m",
        2 => "f",
        3 => "c",
        4 | 9 => "p",
        5 | 20 => "v",
        6 | 21 => "C",
        7 => "I",
        8 => "M",
        10 | 11 => "u",
        12 | 19 => "E",
        13 => "k",
        14 => "s",
        15 => "#",
        16 | 18 => "/",
        24 => "T",
        _ => "t",
    }
}

impl CompletionState {
    pub(crate) fn is_open(&self) -> bool {
        self.open.is_some()
    }
}

impl Workbench {
    fn completion_ctx(&self) -> Option<Ctx> {
        let tab = self.model.active()?;
        let TabContent::Text(e) = &tab.content else {
            return None;
        };
        let (line, col) = e.line_col();
        Some(Ctx {
            path: tab.path.clone(),
            uri: format!("file:///{}", tab.path.to_string_lossy().replace('\\', "/")),
            version: e.version(),
            cursor: e.cursor(),
            line,
            col,
            text: e.buffer().line_text(line),
        })
    }

    pub(crate) fn completion_close(&mut self) -> bool {
        self.completion.pending = None;
        self.completion.open.take().is_some()
    }

    /// Ctrl+Space: ask the providers now, whatever was typed.
    pub(crate) fn completion_invoke(&mut self) {
        if self.hover.host.is_some() {
            self.completion.pending = Some(Pending {
                due: Instant::now(),
                trigger: None,
            });
        }
    }

    /// Watches the editor for typing and cursor moves; opens, refilters or closes the popup, and sends due requests.
    pub(crate) fn pump_completion(&mut self) -> bool {
        if self.hover.host.is_none() {
            return false;
        }
        let Some(ctx) = self.completion_ctx() else {
            self.completion.seen = None;
            self.completion.snippet = None;
            return self.completion_close();
        };
        let prev = self.completion.seen.replace(Seen {
            path: ctx.path.clone(),
            version: ctx.version,
            cursor: ctx.cursor,
        });
        let mut changed = false;
        let same_doc = prev.as_ref().is_some_and(|p| p.path == ctx.path);
        if !same_doc {
            changed |= self.completion_close();
        }
        let edited = same_doc && prev.as_ref().is_some_and(|p| p.version != ctx.version);
        let moved = prev.as_ref().is_some_and(|p| p.cursor != ctx.cursor);
        // Several characters can land between two ticks when typing fast, so a few forward steps still count as typing.
        let typed = edited
            && prev
                .as_ref()
                .is_some_and(|p| (1..=4).contains(&ctx.cursor.wrapping_sub(p.cursor)));
        if edited || moved {
            if let Some(open) = self.completion.open.as_mut() {
                let start = word_start(&ctx.text, ctx.col);
                if ctx.line != open.line || start != open.col || ctx.col < open.col {
                    self.completion.open = None;
                    changed = true;
                } else {
                    let prefix = prefix_of(&ctx.text, start, ctx.col);
                    if prefix != open.prefix {
                        open.shown = filter(&open.items, &prefix);
                        open.prefix = prefix;
                        open.selected = 0;
                        open.top = 0;
                        changed = true;
                        if open.shown.is_empty() {
                            self.completion.open = None;
                        }
                    }
                }
            }
            if !typed {
                self.completion.pending = None;
            }
        }
        if typed && let Some(c) = ctx.text.chars().nth(ctx.col.wrapping_sub(1)) {
            let word = is_word(c);
            let again = self.completion.open.as_ref().is_none_or(|o| o.incomplete);
            if (word || TRIGGERS.contains(c)) && again {
                self.completion.pending = Some(Pending {
                    due: Instant::now() + if word { TYPING_DELAY } else { Duration::ZERO },
                    trigger: (!word).then_some(c),
                });
            }
        }
        if self
            .completion
            .pending
            .as_ref()
            .is_some_and(|p| Instant::now() >= p.due)
            && let Some(p) = self.completion.pending.take()
        {
            self.completion.request += 1;
            self.completion.asked = Some((ctx.path.clone(), ctx.line));
            let character = ctx.text.chars().take(ctx.col).map(char::len_utf16).sum();
            self.hover_forward(LangCommand::Complete {
                id: self.completion.request,
                uri: ctx.uri,
                line: ctx.line,
                character,
                trigger: p.trigger.map(String::from),
            });
        }
        changed
    }

    /// The answer to a request: show it when the cursor is still where the request was made.
    pub(crate) fn completion_apply(
        &mut self,
        id: u64,
        mut items: Vec<CompletionItem>,
        incomplete: bool,
    ) -> bool {
        if id != self.completion.request {
            return false;
        }
        let Some(ctx) = self.completion_ctx() else {
            return false;
        };
        if self.completion.asked.as_ref() != Some(&(ctx.path.clone(), ctx.line)) {
            return false;
        }
        let start = word_start(&ctx.text, ctx.col);
        let prefix = prefix_of(&ctx.text, start, ctx.col);
        items.truncate(2000);
        let shown = filter(&items, &prefix);
        if shown.is_empty() {
            return self.completion.open.take().is_some();
        }
        let selected = shown.iter().position(|&i| items[i].preselect).unwrap_or(0);
        self.completion.open = Some(Open {
            line: ctx.line,
            col: start,
            prefix,
            items,
            shown,
            selected,
            top: 0,
            incomplete,
        });
        self.completion_scroll();
        true
    }

    fn completion_scroll(&mut self) {
        if let Some(o) = self.completion.open.as_mut() {
            if o.selected < o.top {
                o.top = o.selected;
            } else if o.selected >= o.top + VISIBLE_ROWS {
                o.top = o.selected + 1 - VISIBLE_ROWS;
            }
        }
    }

    pub(crate) fn completion_accept(&mut self) -> bool {
        let Some(open) = self.completion.open.take() else {
            return false;
        };
        let Some(&index) = open.shown.get(open.selected) else {
            return false;
        };
        let item = open.items[index].clone();
        let Some(path) = self.model.active().map(|t| t.path.clone()) else {
            return false;
        };
        let Some(e) = self.model.active_editor_mut() else {
            return false;
        };
        let start = e.buffer().line_start(open.line) + open.col;
        let stops = apply(e, &item, start);
        self.completion.seen = Some(Seen {
            path: path.clone(),
            version: e.version(),
            cursor: e.cursor(),
        });
        self.completion.snippet = (stops.len() >= 2).then(|| Snippet {
            path,
            stops,
            current: 0,
            version: e.version(),
            len: e.buffer().len_chars(),
        });
        self.completion.pending = None;
        self.reveal_cursor();
        true
    }

    /// Keeps the snippet's tabstops in step with what is typed, and ends it when the cursor leaves the current one.
    pub(crate) fn pump_snippet(&mut self) -> bool {
        let Some(snippet) = self.completion.snippet.as_mut() else {
            return false;
        };
        let alive = match self.model.active() {
            Some(tab) if tab.path == snippet.path => match &tab.content {
                TabContent::Text(e) => {
                    if e.version() != snippet.version {
                        let len = e.buffer().len_chars();
                        let delta = len as isize - snippet.len as isize;
                        shift_stops(&mut snippet.stops, snippet.current, delta);
                        snippet.version = e.version();
                        snippet.len = len;
                    }
                    let (start, end) = snippet.stops[snippet.current];
                    let sel = e.selection();
                    sel.start >= start && sel.end <= end
                }
                _ => false,
            },
            _ => false,
        };
        if !alive {
            self.completion.snippet = None;
        }
        !alive
    }

    /// Tab and Shift+Tab walk the tabstops of a snippet, Escape leaves it. Returns whether the key was used.
    pub(crate) fn snippet_key(&mut self, key: &str, m: gpui::Modifiers) -> bool {
        if m.control || m.alt || m.platform {
            return false;
        }
        let Some(snippet) = self.completion.snippet.as_mut() else {
            return false;
        };
        let last = snippet.stops.len() - 1;
        let target = match key {
            "tab" if !m.shift => (snippet.current + 1).min(last),
            "tab" => snippet.current.saturating_sub(1),
            "escape" => {
                self.completion.snippet = None;
                return true;
            }
            _ => return false,
        };
        snippet.current = target;
        let (start, end) = snippet.stops[target];
        let done = target == last;
        if done {
            self.completion.snippet = None;
        }
        if let Some(e) = self.model.active_editor_mut() {
            e.select_range(start..end);
        }
        self.reveal_cursor();
        true
    }

    /// Keys the open popup takes; anything else goes on to the editor. Returns whether the key was used.
    pub(crate) fn completion_key(&mut self, key: &str, m: gpui::Modifiers) -> bool {
        if m.control || m.alt || m.platform {
            return false;
        }
        let Some(open) = self.completion.open.as_mut() else {
            return false;
        };
        let last = open.shown.len().saturating_sub(1);
        match key {
            "down" => {
                open.selected = if open.selected >= last {
                    0
                } else {
                    open.selected + 1
                }
            }
            "up" => {
                open.selected = if open.selected == 0 {
                    last
                } else {
                    open.selected - 1
                }
            }
            "pagedown" => open.selected = (open.selected + VISIBLE_ROWS).min(last),
            "pageup" => open.selected = open.selected.saturating_sub(VISIBLE_ROWS),
            "escape" => {
                self.completion.open = None;
            }
            "enter" | "tab" if !m.shift => {
                return self.completion_accept();
            }
            _ => return false,
        }
        self.completion_scroll();
        true
    }

    pub(crate) fn completion_overlay(
        &self,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let open = self.completion.open.as_ref()?;
        let tab = self.model.active()?;
        let TabContent::Text(e) = &tab.content else {
            return None;
        };
        let text = e.buffer().line_text(open.line);
        let bounds = self.scroll.bounds();
        let scrolled = self.scroll.offset();
        let x = f32::from(bounds.origin.x)
            + GUTTER_WIDTH
            + f32::from(crate::x_of_col(window, &text, open.col));
        let y = f32::from(bounds.origin.y)
            + f32::from(scrolled.y)
            + EDITOR_PAD_Y
            + (open.line as f32 + 1.0) * LINE_HEIGHT;
        let v = window.viewport_size();
        let (vw, vh) = (f32::from(v.width), f32::from(v.height));
        let rows = open.shown.len().min(VISIBLE_ROWS);
        let selected = open.shown.get(open.selected).map(|&i| &open.items[i]);
        let docs = selected.and_then(|i| {
            views::hover::blocks(&i.documentation)
                .into_iter()
                .find_map(|b| match b {
                    views::hover::Block::Text(t) => t.lines().next().map(str::to_owned),
                    views::hover::Block::Code(_) => None,
                })
        });
        let height = rows as f32 * ROW_HEIGHT + 8.0 + if docs.is_some() { 26.0 } else { 0.0 };
        let mut el = div()
            .id("completion-popup")
            .occlude()
            .absolute()
            .left(px(x.clamp(4.0, (vw - POPUP_WIDTH - 12.0).max(4.0))))
            .flex()
            .flex_col()
            .w(px(POPUP_WIDTH))
            .py(px(4.))
            .bg(rgb(theme::MENU_BG()))
            .border_1()
            .border_color(rgb(theme::BORDER()))
            .rounded_md()
            .shadow_lg()
            .text_size(px(13.))
            .text_color(rgb(theme::TEXT()));
        el = if y + height > vh - 28.0 {
            el.bottom(px((vh - (y - LINE_HEIGHT)).max(6.0)))
        } else {
            el.top(px(y))
        };
        for (n, &index) in open
            .shown
            .iter()
            .enumerate()
            .skip(open.top)
            .take(VISIBLE_ROWS)
        {
            let item = &open.items[index];
            let mut label = div()
                .flex_1()
                .truncate()
                .child(SharedString::from(item.label.clone()));
            if item.deprecated {
                label = label.line_through();
            }
            el = el.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .h(px(ROW_HEIGHT))
                    .px_2()
                    .when(n == open.selected, |d| d.bg(rgb(theme::SELECTED())))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _: &MouseDownEvent, _w, cx| {
                            if let Some(o) = this.completion.open.as_mut() {
                                o.selected = n;
                            }
                            this.completion_accept();
                            cx.stop_propagation();
                            cx.notify();
                        }),
                    )
                    .child(
                        div()
                            .w(px(14.))
                            .font_family(FONT_FAMILY)
                            .text_color(rgb(theme::TEXT_DIM()))
                            .child(kind_letter(item.kind)),
                    )
                    .child(label)
                    .child(
                        div()
                            .max_w(px(170.))
                            .truncate()
                            .text_size(px(12.))
                            .text_color(rgb(theme::TEXT_DIM()))
                            .child(SharedString::from(item.detail.clone())),
                    ),
            );
        }
        if let Some(d) = docs {
            el = el.child(
                div()
                    .mt(px(4.))
                    .px_2()
                    .pt(px(4.))
                    .truncate()
                    .border_t_1()
                    .border_color(rgb(theme::BORDER()))
                    .text_size(px(12.))
                    .text_color(rgb(theme::TEXT_DIM()))
                    .child(SharedString::from(d)),
            );
        }
        Some(el.into_any_element())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(label: &str) -> CompletionItem {
        CompletionItem {
            label: label.into(),
            kind: 0,
            detail: String::new(),
            documentation: String::new(),
            insert_text: label.into(),
            cursor: None,
            stops: Vec::new(),
            filter_text: String::new(),
            sort_text: String::new(),
            range: None,
            additional: Vec::new(),
            preselect: false,
            deprecated: false,
        }
    }

    #[test]
    fn the_word_before_the_cursor_is_found() {
        assert_eq!(word_start("let foo_bar = 1;", 11), 4);
        assert_eq!(word_start("a.b", 2), 2);
        assert_eq!(word_start("", 0), 0);
        assert_eq!(prefix_of("let foo_bar", 4, 7), "foo");
    }

    #[test]
    fn columns_count_utf16_units() {
        assert_eq!(utf16_to_col("a😀b", 3), 2);
        assert_eq!(utf16_to_col("abc", 9), 3);
        assert_eq!(chars_in_utf16("a😀b", 4), 3);
    }

    #[test]
    fn matches_rank_prefix_then_substring_then_scattered() {
        let items = [
            item("xserde"),
            item("serde_json"),
            item("sd"),
            item("tokio"),
        ];
        let got: Vec<&str> = filter(&items, "sd")
            .iter()
            .map(|&i| items[i].label.as_str())
            .collect();
        assert_eq!(got, vec!["sd", "serde_json", "xserde"]);
        assert_eq!(filter(&items, "").len(), 4);
        assert!(filter(&items, "zz").is_empty());
    }

    #[test]
    fn sort_text_orders_equal_matches() {
        let mut a = item("beta");
        a.sort_text = "0".into();
        let b = item("alpha");
        let items = [b, a];
        assert_eq!(filter(&items, "")[0], 1);
    }

    #[test]
    fn accepting_replaces_the_typed_word_and_places_the_cursor() {
        let mut e = Editor::new("let se\nrest");
        e.set_cursor(6, false);
        let mut it = item("serde");
        it.insert_text = "serde = \"1\"".into();
        it.cursor = Some(9);
        apply(&mut e, &it, 4);
        assert_eq!(e.text(), "let serde = \"1\"\nrest");
        assert_eq!(e.cursor(), 13);
    }

    #[test]
    fn extra_edits_above_shift_the_cursor() {
        let mut e = Editor::new("one\nse");
        e.set_cursor(6, false);
        let mut it = item("serde");
        it.additional = vec![(((0, 0), (0, 0)), "use x;\n".into())];
        apply(&mut e, &it, 4);
        assert_eq!(e.text(), "use x;\none\nserde");
        assert_eq!(e.cursor(), e.text().chars().count());
    }

    #[test]
    fn a_snippet_selects_its_first_tabstop_and_returns_them_all() {
        let mut e = Editor::new(
            "x
fn",
        );
        e.set_cursor(4, false);
        let mut it = item("fn");
        it.insert_text = "fn name(args) {}".into();
        it.stops = vec![(3, 7), (8, 12), (16, 16)];
        let stops = apply(&mut e, &it, 2);
        assert_eq!(
            e.text(),
            "x
fn name(args) {}"
        );
        assert_eq!(stops, vec![(5, 9), (10, 14), (18, 18)]);
        assert_eq!(e.selection(), 5..9);
    }

    #[test]
    fn typing_in_a_tabstop_moves_only_the_ones_behind_it() {
        let mut stops = vec![(5, 9), (10, 14), (18, 18)];
        shift_stops(&mut stops, 0, -3);
        assert_eq!(stops, vec![(5, 6), (7, 11), (15, 15)]);
        let mut stops = vec![(10, 14), (3, 7), (18, 18)];
        shift_stops(&mut stops, 0, 2);
        assert_eq!(stops, vec![(10, 16), (3, 7), (20, 20)]);
    }

    #[test]
    fn edits_apply_against_the_text_before_any_of_them() {
        let mut e = Editor::new(
            "hello
world
",
        );
        apply_text_edits(
            &mut e,
            &[
                (((1, 0), (1, 0)), ">> ".into()),
                (((0, 0), (0, 5)), "HELLO".into()),
                (((1, 5), (1, 5)), "!".into()),
            ],
        );
        assert_eq!(
            e.text(),
            "HELLO
>> world!
"
        );
    }

    #[test]
    fn an_item_range_beyond_the_word_wins() {
        let mut e = Editor::new("a.bc");
        e.set_cursor(3, false);
        let mut it = item("b_item");
        it.range = Some(((0, 2), (0, 4)));
        apply(&mut e, &it, 2);
        assert_eq!(e.text(), "a.b_item");
    }
}
