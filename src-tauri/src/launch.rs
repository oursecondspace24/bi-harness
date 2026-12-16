use std::path::{Path, PathBuf};

/// Finder may send Opened before the sidecar exists. Reserve the first target
/// for the main webview until its bootstrap, then use a new window per file.
#[derive(Default)]
pub(crate) struct LaunchTargets {
    main: Option<String>,
    claimed: bool,
    pending: Vec<String>,
}

fn is_board(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("bihx"))
}

impl LaunchTargets {
    pub(crate) fn from_args(args: impl IntoIterator<Item = PathBuf>) -> Self {
        let mut targets = Self::default();
        for path in args {
            if path.as_os_str().is_empty() || path.as_os_str().to_string_lossy().starts_with('-') {
                continue;
            }
            // The packaged backend runs in the app data directory, not the
            // directory from which the desktop binary was invoked.
            if is_board(&path) || path.is_dir() {
                if let Ok(absolute) = std::path::absolute(&path) {
                    targets.push(absolute);
                }
            }
        }
        targets
    }

    #[cfg(any(target_os = "macos", test))]
    pub(crate) fn add_finder_urls(&mut self, urls: &[tauri::Url]) {
        for url in urls {
            if let Ok(path) = url.to_file_path() {
                if is_board(&path) || path.is_dir() {
                    self.push(path);
                }
            }
        }
    }

    fn push(&mut self, path: PathBuf) {
        let target = path.to_string_lossy().into_owned();
        if !self.claimed {
            if self.main.is_none() {
                self.main = Some(target);
                return;
            }
            if self.main.as_ref() == Some(&target) {
                return;
            }
        }
        if !self.pending.contains(&target) {
            self.pending.push(target);
        }
    }

    pub(crate) fn claim_main(&mut self) -> Option<String> {
        self.claimed = true;
        self.main.clone()
    }

    pub(crate) fn take_windows(&mut self) -> Vec<String> {
        std::mem::take(&mut self.pending)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cold_start_and_multiple_files() {
        let mut targets = LaunchTargets::default();
        let first = std::path::absolute("营收 #50%.BIHX").unwrap();
        let other = std::path::absolute("第二份.bihx").unwrap();
        let first_url = tauri::Url::from_file_path(&first).unwrap();
        targets.add_finder_urls(&[
            tauri::Url::parse("https://example.invalid/sample.bihx").unwrap(),
            tauri::Url::from_file_path(other.with_extension("zip")).unwrap(),
            first_url.clone(),
            tauri::Url::from_file_path(&other).unwrap(),
            first_url.clone(),
        ]);
        assert_eq!(targets.take_windows(), vec![other.to_string_lossy()]);
        assert_eq!(targets.claim_main(), first.to_str().map(String::from));
        // Reload keeps its existing document. Opening it again is a new action.
        assert_eq!(targets.claim_main(), first.to_str().map(String::from));
        targets.add_finder_urls(&[first_url]);
        assert_eq!(targets.take_windows(), vec![first.to_string_lossy()]);
    }

    #[test]
    fn relative_argument_and_finder_do_not_open_twice() {
        let path = PathBuf::from("偏差分析 2026.bihx");
        let absolute = std::path::absolute(&path).unwrap();
        let mut targets = LaunchTargets::from_args([PathBuf::from("-psn_0_1234"), path]);
        targets.add_finder_urls(&[tauri::Url::from_file_path(&absolute).unwrap()]);
        assert!(targets.take_windows().is_empty());
        assert_eq!(targets.claim_main(), absolute.to_str().map(String::from));
    }

    #[test]
    fn existing_project_window_is_not_replaced() {
        let mut targets = LaunchTargets::default();
        assert!(targets.claim_main().is_none());
        let path = std::path::absolute("预算.bihx").unwrap();
        targets.add_finder_urls(&[tauri::Url::from_file_path(&path).unwrap()]);
        assert_eq!(targets.take_windows(), vec![path.to_string_lossy()]);
        assert!(targets.claim_main().is_none());
    }

    #[test]
    fn finder_urls_accept_directories() {
        let mut targets = LaunchTargets::default();
        let dir = std::env::temp_dir();
        let url = tauri::Url::from_file_path(&dir).unwrap();
        let expected = url.to_file_path().unwrap();
        targets.add_finder_urls(&[url]);
        assert_eq!(targets.claim_main(), expected.to_str().map(String::from));
    }
}
