//! What extensions put on the workbench through the language host: status bar items, quick picks and input boxes.
use std::collections::BTreeMap;

use gpui::{AnyElement, ClickEvent, Context, SharedString, div, prelude::*, rgb};
use serde_json::Value;

use crate::language_host::{LangCommand, QuickInput, StatusItem};
use crate::model::Model;
use crate::palette::{InputKind, Palette, PaletteMode};
use crate::{Workbench, theme};

#[derive(Default)]
pub(crate) struct ExtUiState {
    pub(crate) status: BTreeMap<String, StatusItem>,
    pub(crate) decorations: crate::views::decorations::Decorations,
}

/// Status bar text without its `$(icon)` markers.
pub(crate) fn plain_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find("$(") {
        out.push_str(&rest[..start]);
        match rest[start..].find(')') {
            Some(end) => rest = &rest[start + end + 1..],
            None => {
                rest = &rest[start..];
                break;
            }
        }
    }
    out.push_str(rest);
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

impl Model {
    /// Shows a quick pick or input box an extension asked for, replacing one that is still open.
    pub fn show_ext_quick(&mut self, q: QuickInput) {
        if let Some(old) = self.ext_quick.take()
            && old != q.id
        {
            self.ext_answers.push((old, Value::Null));
        }
        self.context_menu = None;
        self.menu_open = None;
        let mut palette = if q.input {
            Palette::input(InputKind::Extension(q.id.clone()), &q.value)
        } else {
            let items = q
                .items
                .iter()
                .map(|i| {
                    let detail = match (&i.description, &i.detail) {
                        (Some(d), Some(x)) => Some(format!("{d}  {x}")),
                        (Some(d), None) => Some(d.clone()),
                        (None, x) => x.clone(),
                    };
                    (i.label.clone(), detail)
                })
                .collect();
            Palette::extension(q.id.clone(), items)
        };
        if q.multi && !q.input {
            palette.make_multi(
                q.items
                    .iter()
                    .enumerate()
                    .filter(|(_, i)| i.picked)
                    .map(|(n, _)| n),
            );
        }
        palette.hint = q.placeholder.or(q.prompt).or(q.title);
        if palette.is_multi() {
            let base = palette
                .hint
                .take()
                .unwrap_or_else(|| "Select items".to_owned());
            palette.hint = Some(format!("{base} (Space ticks, Enter confirms)"));
        }
        palette.error = q.error;
        self.palette = Some(palette);
        self.ext_quick = Some(q.id);
    }

    /// The extension closed its quick input itself.
    pub fn hide_ext_quick(&mut self, id: &str) {
        if self.ext_quick.as_deref() == Some(id) {
            self.ext_quick = None;
            self.palette = None;
        }
    }

    /// Answers `null` for a quick input the user left without choosing.
    pub fn ext_quick_dismissed(&mut self) {
        let Some(id) = self.ext_quick.as_ref() else {
            return;
        };
        let open = self.palette.as_ref().is_some_and(|p| match &p.mode {
            PaletteMode::Extension(pid) | PaletteMode::Input(InputKind::Extension(pid)) => {
                pid == id
            }
            _ => false,
        });
        if !open && let Some(id) = self.ext_quick.take() {
            self.ext_answers.push((id, Value::Null));
        }
    }
}

impl Workbench {
    pub(crate) fn ext_status_changed(&mut self, item: StatusItem) -> bool {
        if !item.visible {
            return self.extui.status.remove(&item.id).is_some();
        }
        self.extui.status.insert(item.id.clone(), item.clone()) != Some(item)
    }

    pub(crate) fn run_status_command(&self, id: &str) {
        if let Some(item) = self.extui.status.get(id)
            && let Some(command) = &item.command
        {
            self.hover_forward(LangCommand::Execute {
                command: command.clone(),
                args: item.args.clone(),
            });
        }
    }

    /// Status items on one side of the status bar, highest priority first.
    pub(crate) fn ext_status_side(&self, left: bool) -> Vec<(String, String, bool)> {
        let mut items: Vec<&StatusItem> = self
            .extui
            .status
            .values()
            .filter(|i| i.alignment_left == left && !plain_text(&i.text).is_empty())
            .collect();
        items.sort_by(|a, b| b.priority.cmp(&a.priority).then_with(|| a.id.cmp(&b.id)));
        items
            .into_iter()
            .map(|i| (i.id.clone(), plain_text(&i.text), i.command.is_some()))
            .collect()
    }

    /// One status bar item of an extension; a click runs its command.
    pub(crate) fn ext_status_element(
        &self,
        id: String,
        text: String,
        clickable: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut el = div()
            .id(SharedString::from(format!("ext-status-{id}")))
            .px_2()
            .child(SharedString::from(text));
        if clickable {
            el = el
                .cursor_pointer()
                .hover(|s| s.bg(rgb(theme::HOVER())))
                .on_click(cx.listener(move |this, _: &ClickEvent, _w, cx| {
                    this.run_status_command(&id);
                    cx.notify();
                }));
        }
        el.into_any_element()
    }

    /// Sends what the user answered, or left unanswered, to the host.
    pub(crate) fn pump_ext_quick(&mut self) {
        self.model.ext_quick_dismissed();
        for (id, result) in std::mem::take(&mut self.model.ext_answers) {
            self.hover_forward(LangCommand::QuickResolve { id, result });
        }
        for command in std::mem::take(&mut self.model.ext_commands) {
            self.hover_forward(LangCommand::Execute {
                command,
                args: Vec::new(),
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::language_host::QuickItem;

    fn pick(id: &str) -> QuickInput {
        QuickInput {
            id: id.into(),
            input: false,
            title: None,
            placeholder: Some("Select a device".into()),
            prompt: None,
            value: String::new(),
            error: None,
            multi: false,
            items: vec![
                QuickItem {
                    label: "Pixel 8".into(),
                    description: Some("emulator".into()),
                    detail: None,
                    picked: false,
                },
                QuickItem {
                    label: "Chrome".into(),
                    description: None,
                    detail: None,
                    picked: true,
                },
            ],
        }
    }

    #[test]
    fn icons_are_dropped_from_status_text() {
        assert_eq!(plain_text("$(device-mobile) No Device"), "No Device");
        assert_eq!(plain_text("a $(x)b $(y)"), "a b");
        assert_eq!(plain_text("$(broken"), "$(broken");
    }

    #[test]
    fn choosing_an_item_answers_with_its_index() {
        let mut m = Model::new(std::env::temp_dir());
        m.show_ext_quick(pick("quick-1"));
        let p = m.palette.as_ref().unwrap();
        assert_eq!(p.placeholder(), "Select a device");
        assert_eq!(p.result_count(), 2);
        m.palette.as_mut().unwrap().move_selection(1);
        m.accept_palette();
        assert_eq!(
            m.ext_answers,
            vec![("quick-1".to_owned(), serde_json::json!({ "selected": [1] }))]
        );
        assert!(m.ext_quick.is_none());
        m.ext_quick_dismissed();
        assert_eq!(m.ext_answers.len(), 1);
    }

    #[test]
    fn a_pick_that_takes_several_answers_with_every_ticked_item() {
        let mut m = Model::new(std::env::temp_dir());
        let mut q = pick("quick-1");
        q.multi = true;
        m.show_ext_quick(q);
        let p = m.palette.as_mut().unwrap();
        assert!(p.is_multi());
        assert!(p.placeholder().ends_with("(Space ticks, Enter confirms)"));
        assert!(!p.is_ticked(0) && p.is_ticked(1));
        p.toggle_selected();
        p.move_selection(1);
        p.toggle_selected();
        p.toggle_selected();
        assert_eq!(p.ticked(), vec![0, 1]);
        m.accept_palette();
        assert_eq!(
            m.ext_answers,
            vec![(
                "quick-1".to_owned(),
                serde_json::json!({ "selected": [0, 1] })
            )]
        );
        assert!(m.palette.is_none() && m.ext_quick.is_none());
    }

    #[test]
    fn a_palette_command_without_a_panel_runs_in_the_language_host() {
        let mut m = Model::new(std::env::temp_dir());
        let tabs = m.tabs.len();
        m.execute_extension_command("dev.select", "Devices: Select", None, None);
        assert_eq!(m.ext_commands, vec!["dev.select".to_owned()]);
        assert_eq!(m.tabs.len(), tabs);
    }

    #[test]
    fn leaving_a_quick_pick_answers_null_once() {
        let mut m = Model::new(std::env::temp_dir());
        m.show_ext_quick(pick("quick-1"));
        m.close_palette();
        m.ext_quick_dismissed();
        m.ext_quick_dismissed();
        assert_eq!(m.ext_answers, vec![("quick-1".to_owned(), Value::Null)]);
    }

    #[test]
    fn a_new_request_dismisses_the_open_one_and_an_input_box_answers_its_text() {
        let mut m = Model::new(std::env::temp_dir());
        m.show_ext_quick(pick("quick-1"));
        let mut input = pick("quick-2");
        input.input = true;
        input.value = "ab".into();
        m.show_ext_quick(input);
        assert_eq!(m.ext_answers, vec![("quick-1".to_owned(), Value::Null)]);
        m.palette.as_mut().unwrap().field.insert("c");
        m.accept_palette();
        assert_eq!(
            m.ext_answers[1],
            ("quick-2".to_owned(), serde_json::json!({ "value": "abc" }))
        );
    }
}
