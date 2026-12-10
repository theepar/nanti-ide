//! Text decorations that extensions put on open files: colours, borders, and text after a line.
use std::collections::HashMap;
use std::path::Path;
use std::rc::Rc;

/// Text an extension shows after a range, as `0xRRGGBBAA` colours.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct DecoText {
    pub text: String,
    pub color: Option<u32>,
    pub background: Option<u32>,
    pub bold: bool,
    pub italic: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct DecoStyle {
    pub color: Option<u32>,
    pub background: Option<u32>,
    pub border: Option<u32>,
    pub bold: bool,
    pub italic: bool,
    pub underline: bool,
    pub strike: bool,
    pub whole_line: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DecoRange {
    pub start: (usize, usize),
    pub end: (usize, usize),
    pub after: Option<DecoText>,
}

/// What one decoration type draws on one file, as the extension last set it.
#[derive(Debug, Clone, PartialEq)]
pub struct DecorationSet {
    pub file: String,
    pub key: String,
    pub style: DecoStyle,
    pub ranges: Vec<DecoRange>,
}

/// The part of a decoration that falls on one line; `to` is `None` up to the end of the line.
#[derive(Debug, Clone)]
pub struct LineDeco {
    pub from: usize,
    pub to: Option<usize>,
    pub style: DecoStyle,
    pub after: Option<Rc<DecoText>>,
}

#[derive(Default)]
struct Indexed {
    lines: HashMap<usize, Vec<LineDeco>>,
}

fn index(set: &DecorationSet) -> Indexed {
    let mut lines: HashMap<usize, Vec<LineDeco>> = HashMap::new();
    for r in &set.ranges {
        let after = r.after.clone().map(Rc::new);
        for line in r.start.0..=r.end.0 {
            let from = if line == r.start.0 { r.start.1 } else { 0 };
            let to = (line == r.end.0).then_some(r.end.1);
            lines.entry(line).or_default().push(LineDeco {
                from,
                to,
                style: set.style,
                after: (line == r.end.0).then(|| after.clone()).flatten(),
            });
        }
    }
    Indexed { lines }
}

/// Every decoration extensions set, by file and then by decoration type.
#[derive(Default)]
pub struct Decorations {
    files: HashMap<String, HashMap<String, Indexed>>,
}

impl Decorations {
    /// Replaces what a type draws on a file; false when nothing visible changed.
    pub fn set(&mut self, set: DecorationSet) -> bool {
        let indexed = index(&set);
        let types = self.files.entry(set.file).or_default();
        if indexed.lines.is_empty() {
            return types
                .remove(&set.key)
                .is_some_and(|old| !old.lines.is_empty());
        }
        types.insert(set.key, indexed);
        true
    }

    pub fn clear_type(&mut self, key: &str) -> bool {
        let mut changed = false;
        for types in self.files.values_mut() {
            changed |= types.remove(key).is_some();
        }
        changed
    }

    pub fn clear_file(&mut self, file: &str) {
        self.files.remove(file);
    }

    pub fn is_empty(&self) -> bool {
        self.files.values().all(HashMap::is_empty)
    }

    /// The decorations that touch a line of a file, in the order their types were set.
    pub fn for_line(&self, file: &str, line: usize) -> Vec<&LineDeco> {
        let Some(types) = self.files.get(file) else {
            return Vec::new();
        };
        types
            .values()
            .filter_map(|t| t.lines.get(&line))
            .flatten()
            .collect()
    }
}

/// The key a file goes by: the uri an extension names it with and the path the IDE has it at agree on it.
pub fn file_key(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/").to_lowercase()
}

pub fn same_file(a: &Path, b: &Path) -> bool {
    file_key(a) == file_key(b)
}

/// The key of a `file:` uri, with its percent escapes undone and no slash before a drive letter.
pub fn uri_key(uri: &str) -> Option<String> {
    let rest = uri.strip_prefix("file://")?;
    let mut bytes = Vec::with_capacity(rest.len());
    let raw = rest.as_bytes();
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'%'
            && let Some(hex) = rest.get(i + 1..i + 3)
            && let Ok(b) = u8::from_str_radix(hex, 16)
        {
            bytes.push(b);
            i += 3;
        } else {
            bytes.push(raw[i]);
            i += 1;
        }
    }
    let text = String::from_utf8(bytes).ok()?.replace('\\', "/");
    let text = match text.as_bytes() {
        [b'/', d, b':', ..] if d.is_ascii_alphabetic() => text[1..].to_owned(),
        _ => text,
    };
    Some(text.to_lowercase())
}

const NAMED: &[(&str, u32)] = &[
    ("red", 0xff0000ff),
    ("green", 0x008000ff),
    ("blue", 0x0000ffff),
    ("yellow", 0xffff00ff),
    ("orange", 0xffa500ff),
    ("purple", 0x800080ff),
    ("cyan", 0x00ffffff),
    ("magenta", 0xff00ffff),
    ("white", 0xffffffff),
    ("black", 0x000000ff),
    ("gray", 0x808080ff),
    ("grey", 0x808080ff),
    ("transparent", 0x00000000),
];

const THEME_COLORS: &[(&str, u32)] = &[
    ("editorError.foreground", 0xe5534bff),
    ("errorForeground", 0xe5534bff),
    ("editorWarning.foreground", 0xcca700ff),
    ("editorInfo.foreground", 0x3794ffff),
    ("editorHint.foreground", 0xeeeeeeb3),
    ("editorCodeLens.foreground", 0x999999ff),
    ("editorLineNumber.foreground", 0x858585ff),
    ("descriptionForeground", 0x9d9d9dff),
    ("editor.wordHighlightBackground", 0x575757b8),
    ("editor.findMatchHighlightBackground", 0xea5c0055),
    ("editor.selectionHighlightBackground", 0xadd6ff26),
    ("editorError.background", 0xe5534b33),
    ("editorWarning.background", 0xcca70033),
    ("editorInfo.background", 0x3794ff33),
    ("terminal.ansiRed", 0xcd3131ff),
    ("terminal.ansiGreen", 0x0dbc79ff),
    ("terminal.ansiYellow", 0xe5e510ff),
    ("terminal.ansiBlue", 0x2472c8ff),
];

/// A CSS colour as `0xRRGGBBAA`: hex, `rgb()`/`rgba()`, a few names, and `theme:<id>` for theme colours.
pub fn parse_color(text: &str) -> Option<u32> {
    let text = text.trim();
    if let Some(id) = text.strip_prefix("theme:") {
        return THEME_COLORS.iter().find(|(n, _)| *n == id).map(|(_, c)| *c);
    }
    if let Some(hex) = text.strip_prefix('#') {
        let digit = |i: usize| u32::from_str_radix(hex.get(i..=i)?, 16).ok();
        return match hex.len() {
            3 | 4 => {
                let (r, g, b) = (digit(0)?, digit(1)?, digit(2)?);
                let a = if hex.len() == 4 { digit(3)? } else { 15 };
                Some(((r * 17) << 24) | ((g * 17) << 16) | ((b * 17) << 8) | (a * 17))
            }
            6 => Some((u32::from_str_radix(hex, 16).ok()? << 8) | 0xff),
            8 => u32::from_str_radix(hex, 16).ok(),
            _ => None,
        };
    }
    let lower = text.to_ascii_lowercase();
    if let Some(args) = lower
        .strip_prefix("rgba(")
        .or_else(|| lower.strip_prefix("rgb("))
        .and_then(|a| a.strip_suffix(')'))
    {
        let parts: Vec<&str> = args
            .split([',', '/', ' '])
            .filter(|p| !p.is_empty())
            .collect();
        let channel = |i: usize| -> Option<u32> {
            let v: f32 = parts.get(i)?.trim_end_matches('%').parse().ok()?;
            Some(v.clamp(0.0, 255.0).round() as u32)
        };
        let alpha = match parts.get(3) {
            Some(a) => {
                let v: f32 = a.trim_end_matches('%').parse().ok()?;
                let v = if a.ends_with('%') { v / 100.0 } else { v };
                (v.clamp(0.0, 1.0) * 255.0).round() as u32
            }
            None => 255,
        };
        return Some((channel(0)? << 24) | (channel(1)? << 16) | (channel(2)? << 8) | alpha);
    }
    NAMED.iter().find(|(n, _)| *n == lower).map(|(_, c)| *c)
}

fn flag(v: &serde_json::Value, key: &str) -> bool {
    v[key].as_bool() == Some(true)
}

fn color(v: &serde_json::Value, key: &str) -> Option<u32> {
    parse_color(v[key].as_str()?)
}

fn text(v: &serde_json::Value) -> Option<DecoText> {
    Some(DecoText {
        text: v["text"].as_str()?.to_owned(),
        color: color(v, "color"),
        background: color(v, "background"),
        bold: flag(v, "bold"),
        italic: flag(v, "italic"),
    })
}

/// Reads the `editor.setDecorations` notification of the extension host.
pub fn parse_set(params: &serde_json::Value) -> Option<DecorationSet> {
    let style = &params["style"];
    let pos = |v: &serde_json::Value| Some((v[0].as_u64()? as usize, v[1].as_u64()? as usize));
    Some(DecorationSet {
        file: uri_key(params["uri"].as_str()?)?,
        key: params["key"].as_str()?.to_owned(),
        style: DecoStyle {
            color: color(style, "color"),
            background: color(style, "background"),
            border: color(style, "border"),
            bold: flag(style, "bold"),
            italic: flag(style, "italic"),
            underline: flag(style, "underline"),
            strike: flag(style, "strike"),
            whole_line: flag(style, "wholeLine"),
        },
        ranges: params["ranges"]
            .as_array()?
            .iter()
            .filter_map(|r| {
                Some(DecoRange {
                    start: pos(&r["s"])?,
                    end: pos(&r["e"])?,
                    after: text(&r["after"]),
                })
            })
            .collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn colours_parse_from_css_forms_and_theme_ids() {
        assert_eq!(parse_color("#f00"), Some(0xff0000ff));
        assert_eq!(parse_color("#11223344"), Some(0x11223344));
        assert_eq!(parse_color("#336699"), Some(0x336699ff));
        assert_eq!(parse_color("rgba(255, 0, 0, 0.5)"), Some(0xff000080));
        assert_eq!(parse_color("rgb(0 128 255)"), Some(0x0080ffff));
        assert_eq!(parse_color("Red"), Some(0xff0000ff));
        assert_eq!(
            parse_color("theme:editorError.foreground"),
            Some(0xe5534bff)
        );
        assert_eq!(parse_color("theme:nope"), None);
        assert_eq!(parse_color("#12"), None);
    }

    #[test]
    fn a_uri_and_a_path_agree_on_the_key_of_a_file() {
        let path = Path::new(r"C:\Work\My App\a.txt");
        assert_eq!(
            uri_key("file:///c%3A/Work/My%20App/a.txt"),
            Some(file_key(path))
        );
        assert_eq!(
            uri_key("file:///home/me/a.txt"),
            Some("/home/me/a.txt".into())
        );
        assert_eq!(uri_key("untitled:1"), None);
    }

    fn set(key: &str, line: usize) -> DecorationSet {
        parse_set(&json!({
            "uri": "file:///c%3A/w/a.txt",
            "key": key,
            "style": { "background": "#ff000033", "bold": true, "wholeLine": true },
            "ranges": [
                { "s": [line, 2], "e": [line + 1, 4], "after": { "text": "  note", "color": "theme:editorError.foreground" } },
                { "s": [9, 0], "e": [9, 0] },
            ],
        }))
        .unwrap()
    }

    #[test]
    fn a_range_over_two_lines_is_split_per_line_and_the_after_text_sits_on_its_last_line() {
        let mut d = Decorations::default();
        assert!(d.set(set("a", 1)));
        let first = d.for_line("c:/w/a.txt", 1);
        assert_eq!(first.len(), 1);
        assert_eq!((first[0].from, first[0].to), (2, None));
        assert!(first[0].after.is_none() && first[0].style.bold && first[0].style.whole_line);
        let second = d.for_line("c:/w/a.txt", 2);
        assert_eq!((second[0].from, second[0].to), (0, Some(4)));
        assert_eq!(second[0].after.as_ref().unwrap().text, "  note");
        assert_eq!(second[0].after.as_ref().unwrap().color, Some(0xe5534bff));
        assert!(d.for_line("c:/w/other.txt", 1).is_empty());
        assert_eq!(d.for_line("c:/w/a.txt", 9).len(), 1);
    }

    #[test]
    fn setting_again_replaces_and_clearing_a_type_removes_it() {
        let mut d = Decorations::default();
        d.set(set("a", 1));
        d.set(set("a", 5));
        assert!(d.for_line("c:/w/a.txt", 1).is_empty());
        assert_eq!(d.for_line("c:/w/a.txt", 5).len(), 1);
        d.set(set("b", 5));
        assert_eq!(d.for_line("c:/w/a.txt", 5).len(), 2);
        assert!(d.clear_type("a"));
        assert!(!d.clear_type("a"));
        assert_eq!(d.for_line("c:/w/a.txt", 5).len(), 1);
        d.clear_file("c:/w/a.txt");
        assert!(d.is_empty());
    }
}
