//! Hover cards in the editor: what the language providers of installed extensions say about the word under the pointer.
use std::time::Duration;

use gpui::{
    AnyElement, Context, IntoElement, Pixels, Point, SharedString, Window, div, prelude::*, px, rgb,
};

use crate::language_host::{LangCommand, LangEvent, LanguageHost};
use crate::{FONT_FAMILY, Workbench, theme};

const REST_DELAY: Duration = Duration::from_millis(350);
const CARD_WIDTH: f32 = 520.0;
const MAX_BLOCKS: usize = 12;

#[derive(Default)]
pub(crate) struct HoverState {
    pub(crate) host: Option<LanguageHost>,
    /// The document position a request was sent for, or the card shows.
    target: Option<(String, usize, usize)>,
    request: u64,
    definition: u64,
    at: (f32, f32),
    card: Option<Vec<Block>>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Block {
    Text(String),
    Code(String),
}

/// Markdown reduced to what a small card can show: paragraphs of plain text and code blocks.
pub(crate) fn blocks(markdown: &str) -> Vec<Block> {
    let mut out = Vec::new();
    let mut text = String::new();
    let mut code: Option<String> = None;
    let flush = |text: &mut String, out: &mut Vec<Block>| {
        let t = text.trim();
        if !t.is_empty() {
            out.push(Block::Text(t.to_owned()));
        }
        text.clear();
    };
    for line in markdown.lines() {
        if line.trim_start().starts_with("```") {
            match code.take() {
                Some(c) => out.push(Block::Code(c.trim_end().to_owned())),
                None => {
                    flush(&mut text, &mut out);
                    code = Some(String::new());
                }
            }
        } else if let Some(c) = code.as_mut() {
            c.push_str(line);
            c.push('\n');
        } else if line.trim().is_empty()
            || (line.trim().len() >= 3 && line.trim_matches(['-', '_', '*', ' ']).is_empty())
        {
            flush(&mut text, &mut out);
        } else {
            if !text.is_empty() {
                text.push('\n');
            }
            text.push_str(&plain(line));
        }
    }
    if let Some(c) = code {
        out.push(Block::Code(c.trim_end().to_owned()));
    }
    flush(&mut text, &mut out);
    out
}

/// One line of markdown without its markup: headings, emphasis, inline code and links keep only their words.
fn plain(line: &str) -> String {
    let line = line.trim_start().trim_start_matches('#').trim_start();
    let mut out = String::with_capacity(line.len());
    let chars: Vec<char> = line.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '*' | '`' => {}
            '\\' if i + 1 < chars.len() => {
                i += 1;
                out.push(chars[i]);
            }
            '[' => {
                if let Some(close) = chars[i..].iter().position(|&c| c == ']')
                    && chars.get(i + close + 1) == Some(&'(')
                    && let Some(end) = chars[i + close..].iter().position(|&c| c == ')')
                {
                    out.extend(&chars[i + 1..i + close]);
                    i += close + end;
                } else {
                    out.push('[');
                }
            }
            c => out.push(c),
        }
        i += 1;
    }
    out
}

impl Workbench {
    pub(crate) fn hover_forward(&self, cmd: LangCommand) {
        if let Some(host) = self.hover.host.as_ref() {
            host.send(cmd);
        }
    }

    /// Asks the providers where the name at the cursor, or at `offset` when given, is defined.
    pub(crate) fn go_to_definition(&mut self, offset: Option<usize>) {
        if self.hover.host.is_none() {
            return;
        }
        let Some(tab) = self.model.active() else {
            return;
        };
        let crate::model::TabContent::Text(e) = &tab.content else {
            return;
        };
        let buffer = e.buffer();
        let at = offset.unwrap_or_else(|| e.cursor());
        let line = buffer.line_of(at);
        let character = buffer
            .line_text(line)
            .chars()
            .take(at - buffer.line_start(line))
            .map(char::len_utf16)
            .sum();
        let uri = format!("file:///{}", tab.path.to_string_lossy().replace('\\', "/"));
        self.hover.definition += 1;
        let id = self.hover.definition;
        self.hover_forward(LangCommand::Definition {
            id,
            uri,
            line,
            character,
        });
    }

    /// Opens the first location (in this tab when it is the same file) and puts the cursor on the name.
    fn jump_to(&mut self, locations: &[crate::language_host::Location]) -> bool {
        let Some(target) = locations.first() else {
            return false;
        };
        let norm = |s: &str| s.replace('\\', "/").to_lowercase();
        let wanted = norm(&target.path);
        let here = self
            .model
            .active()
            .is_some_and(|t| norm(&t.path.to_string_lossy()) == wanted);
        if !here {
            self.model.open_file(std::path::Path::new(&target.path));
        }
        let ((line, character), _) = target.range;
        let Some(e) = self.model.active_editor_mut() else {
            return true;
        };
        let buffer = e.buffer();
        let line = line.min(buffer.len_lines().saturating_sub(1));
        let mut units = 0;
        let col = buffer
            .line_text(line)
            .chars()
            .take_while(|c| {
                let before = units;
                units += c.len_utf16();
                before < character
            })
            .count();
        let at = buffer.line_start(line) + col;
        e.set_cursor(at, false);
        self.hover_clear();
        self.completion_close();
        self.reveal_cursor();
        true
    }

    /// Puts what an extension changed through `workspace.applyEdit` into the open tab of each file, or into the file on
    /// disk when it is not open. Returns whether an open tab changed.
    fn apply_workspace_edit(&mut self, files: Vec<crate::language_host::FileEdit>) -> bool {
        use crate::views::completion::apply_text_edits;
        let norm = |p: &std::path::Path| p.to_string_lossy().replace('\\', "/").to_lowercase();
        let mut changed = false;
        for file in files {
            let wanted = norm(&file.path);
            let tab = self.model.tabs.iter_mut().find(|t| norm(&t.path) == wanted);
            match tab.map(|t| &mut t.content) {
                Some(crate::model::TabContent::Text(e)) => {
                    apply_text_edits(e, &file.edits);
                    changed = true;
                }
                Some(_) => {}
                None => {
                    let Ok(text) = std::fs::read_to_string(&file.path) else {
                        continue;
                    };
                    let mut e = editor_core::Editor::new(&text);
                    apply_text_edits(&mut e, &file.edits);
                    if e.text() != text {
                        let _ = std::fs::write(&file.path, e.text());
                    }
                }
            }
        }
        changed
    }

    pub(crate) fn hover_clear(&mut self) {
        self.hover.target = None;
        self.hover.card = None;
        self.hover.request += 1;
    }

    pub(crate) fn pump_hover(&mut self) -> bool {
        let Some(host) = self.hover.host.as_ref() else {
            return false;
        };
        let mut changed = false;
        let events = host.poll();
        self.pump_custom_views();
        for event in events {
            match event {
                LangEvent::Hover { id, contents } => {
                    if id != self.hover.request {
                        continue;
                    }
                    let mut shown: Vec<Block> = contents.iter().flat_map(|m| blocks(m)).collect();
                    shown.truncate(MAX_BLOCKS);
                    if !shown.is_empty() {
                        self.hover.card = Some(shown);
                        changed = true;
                    }
                }
                LangEvent::Completions {
                    id,
                    items,
                    incomplete,
                } => changed |= self.completion_apply(id, items, incomplete),
                LangEvent::Definition { id, locations } => {
                    if id == self.hover.definition {
                        changed |= self.jump_to(&locations);
                    }
                }
                LangEvent::ApplyEdit { files } => changed |= self.apply_workspace_edit(files),
                LangEvent::StatusItem(item) => changed |= self.ext_status_changed(item),
                LangEvent::StatusDispose { id } => {
                    changed |= self.extui.status.remove(&id).is_some();
                }
                LangEvent::QuickShow(q) => {
                    self.model.show_ext_quick(q);
                    changed = true;
                }
                LangEvent::QuickHide { id } => {
                    self.model.hide_ext_quick(&id);
                    changed = true;
                }
                LangEvent::Decorations(set) => changed |= self.extui.decorations.set(set),
                LangEvent::Diagnostics { owner, path, items } => {
                    self.model.problems.set_ext(owner, path, items);
                    changed = true;
                }
                LangEvent::DiagnosticsClear { owner } => {
                    self.model.problems.clear_ext(&owner);
                    changed = true;
                }
                LangEvent::DecorationsClear { key } => {
                    changed |= self.extui.decorations.clear_type(&key);
                }
                LangEvent::Message(m) => {
                    self.model.message = Some(m);
                    changed = true;
                }
                other @ (LangEvent::CustomOpened { .. } | LangEvent::Webview { .. }) => {
                    changed |= self.pump_custom_event(other);
                }
            }
        }
        self.pump_ext_quick();
        changed
    }

    /// The pointer moved over the editor: after it rests on a word, ask the providers about it.
    pub(crate) fn hover_move(
        &mut self,
        at: Point<Pixels>,
        window: &Window,
        cx: &mut Context<Self>,
    ) {
        if self.hover.host.is_none() {
            return;
        }
        let Some(target) = self.hover_target(at, window) else {
            if self.hover.target.is_some() {
                self.hover_clear();
                cx.notify();
            }
            return;
        };
        if self.hover.target.as_ref() == Some(&target) {
            return;
        }
        let had_card = self.hover.card.take().is_some();
        self.hover.target = Some(target.clone());
        self.hover.request += 1;
        self.hover.at = (f32::from(at.x), f32::from(at.y));
        let id = self.hover.request;
        if had_card {
            cx.notify();
        }
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(REST_DELAY).await;
            let _ = this.update(cx, |wb, _| {
                if wb.hover.request == id {
                    let (uri, line, character) = target;
                    wb.hover_forward(LangCommand::Hover {
                        id,
                        uri,
                        line,
                        character,
                    });
                }
            });
        })
        .detach();
    }

    /// The document URI and the (line, UTF-16 column) under the pointer, only when it is over a word character.
    fn hover_target(&self, at: Point<Pixels>, window: &Window) -> Option<(String, usize, usize)> {
        let offset = self.position_at(at, window)?;
        let tab = self.model.active()?;
        let crate::model::TabContent::Text(e) = &tab.content else {
            return None;
        };
        let buffer = e.buffer();
        let line = buffer.line_of(offset);
        let col = offset - buffer.line_start(line);
        let text = buffer.line_text(line);
        let under = text.chars().nth(col)?;
        if under.is_whitespace() {
            return None;
        }
        let character = text.chars().take(col).map(char::len_utf16).sum();
        let uri = format!("file:///{}", tab.path.to_string_lossy().replace('\\', "/"));
        Some((uri, line, character))
    }

    pub(crate) fn hover_overlay(&self, window: &Window) -> Option<AnyElement> {
        let card = self.hover.card.as_ref()?;
        let v = window.viewport_size();
        let (vw, vh) = (f32::from(v.width), f32::from(v.height));
        let (x, y) = self.hover.at;
        let left = x.clamp(4.0, (vw - CARD_WIDTH - 12.0).max(4.0));
        let mut el = div()
            .id("hover-card")
            .absolute()
            .left(px(left))
            .flex()
            .flex_col()
            .w(px(CARD_WIDTH))
            .max_h(px(vh * 0.5))
            .overflow_hidden()
            .gap(px(6.))
            .px_3()
            .py(px(6.))
            .bg(rgb(theme::MENU_BG()))
            .border_1()
            .border_color(rgb(theme::BORDER()))
            .rounded_md()
            .shadow_lg()
            .text_size(px(13.))
            .text_color(rgb(theme::TEXT()));
        el = if y > vh * 0.55 {
            el.bottom(px((vh - y + 8.0).max(6.0)))
        } else {
            el.top(px(y + 20.0))
        };
        for block in card {
            el = match block {
                Block::Text(t) => el.child(SharedString::from(t.clone())),
                Block::Code(c) => el.child(
                    div()
                        .font_family(FONT_FAMILY)
                        .text_size(px(12.5))
                        .px_2()
                        .py(px(4.))
                        .rounded_sm()
                        .bg(rgb(theme::HOVER()))
                        .child(SharedString::from(c.clone())),
                ),
            };
        }
        Some(el.into_any_element())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markdown_becomes_text_and_code_blocks() {
        let md = "### `name`\n\nThe **package** [name](https://x.y) of a crate.\n\n---\n```toml\nname = \"a\"\n```\nTail";
        assert_eq!(
            blocks(md),
            vec![
                Block::Text("name".into()),
                Block::Text("The package name of a crate.".into()),
                Block::Code("name = \"a\"".into()),
                Block::Text("Tail".into()),
            ]
        );
    }

    #[test]
    fn an_unclosed_fence_still_shows_its_code() {
        assert_eq!(
            blocks("```rs\nlet a = 1;"),
            vec![Block::Code("let a = 1;".into())]
        );
        assert!(blocks("  \n").is_empty());
    }
}
