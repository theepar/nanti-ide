use std::collections::HashMap;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use syntax::{Diagnostic, Language};

use crate::model::{Tab, TabContent};

pub const DEBOUNCE: Duration = Duration::from_millis(300);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProblemFile {
    pub path: PathBuf,
    pub title: String,
    pub items: Vec<Diagnostic>,
}

struct Entry {
    version: u64,
    seen: u64,
    seen_at: Instant,
    items: Vec<Diagnostic>,
}

#[derive(Default)]
pub struct Problems {
    cache: HashMap<PathBuf, Entry>,
    /// What extensions report, by collection and then by file.
    ext: HashMap<String, HashMap<PathBuf, Vec<Diagnostic>>>,
    pub files: Vec<ProblemFile>,
}

impl Problems {
    pub fn total(&self) -> usize {
        self.files.iter().map(|f| f.items.len()).sum()
    }

    pub fn refresh(&mut self, tabs: &[Tab], now: Instant, debounce: Duration) -> bool {
        let mut files = Vec::new();
        let mut live: Vec<&PathBuf> = Vec::new();
        for t in tabs {
            let TabContent::Text(e) = &t.content else {
                continue;
            };
            let Some(lang) = Language::from_path(&t.path) else {
                continue;
            };
            if e.buffer().len_chars() > syntax::MAX_BYTES {
                continue;
            }
            live.push(&t.path);
            let version = e.buffer().version();
            let entry = self.cache.entry(t.path.clone()).or_insert_with(|| Entry {
                version: u64::MAX,
                seen: version,
                seen_at: now.checked_sub(debounce).unwrap_or(now),
                items: Vec::new(),
            });
            if entry.seen != version {
                entry.seen = version;
                entry.seen_at = now;
            }
            if entry.version != version && now.duration_since(entry.seen_at) >= debounce {
                entry.items = syntax::diagnostics(lang, &e.text());
                entry.version = version;
            }
            if !entry.items.is_empty() {
                files.push(ProblemFile {
                    path: t.path.clone(),
                    title: t.title.clone(),
                    items: entry.items.clone(),
                });
            }
        }
        self.cache.retain(|p, _| live.contains(&p));
        for (path, items) in self.ext.values().flatten() {
            if let Some(f) = files
                .iter_mut()
                .find(|f| crate::views::decorations::same_file(&f.path, path))
            {
                f.items.extend(items.iter().cloned());
                continue;
            }
            let title = tabs
                .iter()
                .find(|t| crate::views::decorations::same_file(&t.path, path))
                .map(|t| t.title.clone())
                .or_else(|| path.file_name().map(|n| n.to_string_lossy().into_owned()))
                .unwrap_or_else(|| path.display().to_string());
            files.push(ProblemFile {
                path: path.clone(),
                title,
                items: items.clone(),
            });
        }
        let changed = files != self.files;
        self.files = files;
        changed
    }

    /// Takes what a collection of an extension reports for one file; an empty list drops it.
    pub fn set_ext(&mut self, owner: String, path: PathBuf, items: Vec<Diagnostic>) {
        let files = self.ext.entry(owner).or_default();
        if items.is_empty() {
            files.remove(&path);
        } else {
            files.insert(path, items);
        }
    }

    pub fn clear_ext(&mut self, owner: &str) {
        self.ext.remove(owner);
    }

    pub fn update_lsp_diagnostics(
        &mut self,
        path: PathBuf,
        title: String,
        items: Vec<Diagnostic>,
    ) -> bool {
        let entry = self.cache.entry(path.clone()).or_insert_with(|| Entry {
            version: 0,
            seen: 0,
            seen_at: Instant::now(),
            items: Vec::new(),
        });
        entry.items = items.clone();
        if items.is_empty() {
            self.files.retain(|f| f.path != path);
        } else if let Some(f) = self.files.iter_mut().find(|f| f.path == path) {
            f.items = items;
        } else {
            self.files.push(ProblemFile { path, title, items });
        }
        true
    }
}

#[cfg(test)]
mod ext_tests {
    use super::*;
    use syntax::Severity;

    fn warning(line: usize) -> Diagnostic {
        Diagnostic {
            line,
            col: 0,
            len: 3,
            message: "w".into(),
            severity: Severity::Warning,
        }
    }

    #[test]
    fn extension_diagnostics_show_up_for_files_that_are_not_open_and_clear_by_collection() {
        let mut p = Problems::default();
        p.set_ext(
            "lint-1".into(),
            PathBuf::from("c:/w/a.txt"),
            vec![warning(2)],
        );
        p.set_ext(
            "lint-2".into(),
            PathBuf::from("C:/w/a.txt"),
            vec![warning(4)],
        );
        assert!(p.refresh(&[], Instant::now(), DEBOUNCE));
        assert_eq!(p.total(), 2);
        assert_eq!(p.files.len(), 1);
        p.clear_ext("lint-1");
        p.refresh(&[], Instant::now(), DEBOUNCE);
        assert_eq!(p.total(), 1);
        p.set_ext("lint-2".into(), PathBuf::from("C:/w/a.txt"), Vec::new());
        p.refresh(&[], Instant::now(), DEBOUNCE);
        assert!(p.files.is_empty());
    }
}
