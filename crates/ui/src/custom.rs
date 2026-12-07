//! Custom editors contributed by extensions (`contributes.customEditors`): which files they claim.
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::Value;

#[derive(Debug, Clone, PartialEq)]
pub struct CustomSpec {
    pub view_type: String,
    pub display_name: String,
    pub patterns: Vec<String>,
}

static SPECS: Mutex<Vec<CustomSpec>> = Mutex::new(Vec::new());
static BYPASS: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

pub fn set_specs(specs: Vec<CustomSpec>) {
    *SPECS.lock().unwrap() = specs;
}

/// The custom editor that opens `path` by default, unless the file was set to open as text.
pub fn spec_for(path: &Path) -> Option<CustomSpec> {
    if BYPASS.lock().unwrap().iter().any(|p| p == path) {
        return None;
    }
    SPECS
        .lock()
        .unwrap()
        .iter()
        .find(|s| s.patterns.iter().any(|p| matches(p, path)))
        .cloned()
}

/// Makes the next open of `path` show the text editor.
pub fn bypass(path: &Path) {
    let mut list = BYPASS.lock().unwrap();
    if !list.iter().any(|p| p == path) {
        list.push(path.to_path_buf());
    }
}

/// The editors an extension's manifest asks to open files by default; catch-all patterns are ignored.
pub fn from_manifest(manifest: &Value) -> Vec<CustomSpec> {
    manifest["contributes"]["customEditors"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|e| {
            e["priority"]
                .as_str()
                .is_none_or(|p| p == "default" || p == "builtin")
        })
        .filter_map(|e| {
            let view_type = e["viewType"].as_str()?.to_owned();
            let patterns: Vec<String> = e["selector"]
                .as_array()?
                .iter()
                .filter_map(|s| s["filenamePattern"].as_str())
                .filter(|p| !matches!(*p, "*" | "*.*" | "**" | "**/*" | "**/*.*"))
                .flat_map(expand_braces)
                .collect();
            (!patterns.is_empty()).then(|| CustomSpec {
                display_name: e["displayName"].as_str().unwrap_or(&view_type).to_owned(),
                view_type,
                patterns,
            })
        })
        .collect()
}

pub fn specs_of(dirs: &[PathBuf]) -> Vec<CustomSpec> {
    let mut seen = HashSet::new();
    dirs.iter()
        .filter_map(|d| std::fs::read_to_string(d.join("package.json")).ok())
        .filter_map(|t| serde_json::from_str::<Value>(t.trim_start_matches('\u{feff}')).ok())
        .flat_map(|m| from_manifest(&m))
        .filter(|s| seen.insert(s.view_type.clone()))
        .collect()
}

fn expand_braces(pattern: &str) -> Vec<String> {
    let Some(open) = pattern.find('{') else {
        return vec![pattern.to_owned()];
    };
    let Some(close) = pattern[open..].find('}').map(|c| c + open) else {
        return vec![pattern.to_owned()];
    };
    pattern[open + 1..close]
        .split(',')
        .flat_map(|alt| {
            expand_braces(&format!(
                "{}{alt}{}",
                &pattern[..open],
                &pattern[close + 1..]
            ))
        })
        .collect()
}

/// A file name pattern (`*.ext`, `name.*`, `dir/*.ext`, `**/x`) against a path; a pattern without a slash looks at the
/// file name only.
pub fn matches(pattern: &str, path: &Path) -> bool {
    let full = path.to_string_lossy().replace('\\', "/").to_lowercase();
    let pattern = pattern.to_lowercase();
    if !pattern.contains('/') {
        let name = full.rsplit('/').next().unwrap_or(&full);
        return glob(pattern.as_bytes(), name.as_bytes());
    }
    let pattern = pattern.trim_start_matches("**/");
    let start = std::iter::once(0).chain(full.match_indices('/').map(|(i, _)| i + 1));
    start
        .into_iter()
        .any(|i| glob(pattern.as_bytes(), &full.as_bytes()[i..]))
}

fn glob(p: &[u8], t: &[u8]) -> bool {
    match p.split_first() {
        None => t.is_empty(),
        Some((b'*', rest)) => {
            if let Some(rest) = rest.strip_prefix(b"*") {
                let rest = rest.strip_prefix(b"/").unwrap_or(rest);
                return (0..=t.len()).any(|i| glob(rest, &t[i..]));
            }
            (0..=t.len())
                .take_while(|&i| i == 0 || t[i - 1] != b'/')
                .any(|i| glob(rest, &t[i..]))
        }
        Some((b'?', rest)) => !t.is_empty() && t[0] != b'/' && glob(rest, &t[1..]),
        Some((c, rest)) => t.first() == Some(c) && glob(rest, &t[1..]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn name_patterns_look_at_the_file_name() {
        assert!(matches("*.nanti", Path::new(r"C:\w\sub\A.NANTI")));
        assert!(!matches("*.nanti", Path::new("a.nanti.txt")));
        assert!(matches("data.*", Path::new("/x/data.bin")));
        assert!(matches("**/*.csv", Path::new("/x/y/z.csv")));
        assert!(matches("docs/*.md", Path::new("/p/docs/a.md")));
        assert!(!matches("docs/*.md", Path::new("/p/docs/deep/a.md")));
    }

    #[test]
    fn braces_expand_and_catch_alls_are_ignored() {
        assert_eq!(expand_braces("*.{a,b}"), vec!["*.a", "*.b"]);
        let manifest = json!({"contributes": {"customEditors": [
            {"viewType": "x.all", "selector": [{"filenamePattern": "*"}]},
            {"viewType": "x.opt", "priority": "option", "selector": [{"filenamePattern": "*.opt"}]},
            {"viewType": "x.img", "displayName": "Img", "selector": [{"filenamePattern": "*.{xi,xj}"}]},
        ]}});
        let specs = from_manifest(&manifest);
        assert_eq!(specs.len(), 1);
        assert_eq!(specs[0].view_type, "x.img");
        assert_eq!(specs[0].patterns, vec!["*.xi", "*.xj"]);
    }
}
