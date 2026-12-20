//! Composer slash tokens, shared by mode parsing and explicit skill selection.
use bih_core::{HarnessError, HarnessResult};
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

struct Token<'a> {
    start: usize,
    name: &'a str,
}

fn tokens(text: &str) -> Vec<Token<'_>> {
    static PART: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)`+|~{3,}|(?:https?|ftp|file)://[^\s，。；！？]+|/[\w.-]+").unwrap()
    });
    static SCHEME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)(?:^|\b)(?:https?|ftp|file|mailto|[a-z]):$").unwrap());

    let mut out = Vec::new();
    if !text.contains('/') {
        return out;
    }
    let mut pos = 0;
    while let Some(part) = PART.find_at(text, pos) {
        pos = part.end();
        let raw = part.as_str();
        if raw.starts_with(['`', '~']) {
            // Ignore inline and fenced code, including an unfinished block.
            let Some(end) = text[pos..].find(raw) else {
                break;
            };
            pos += end + raw.len();
            continue;
        }
        let Some(name) = raw.strip_prefix('/') else {
            continue;
        }; // URL
        let before = &text[..part.start()];
        if let Some(prev) = before.chars().next_back() {
            if matches!(prev, '\u{3400}'..='\u{9fff}' | '\u{f900}'..='\u{faff}' | '。') {
                let segment = before
                    .rsplit(|c: char| c.is_whitespace() || "，。；！？".contains(c))
                    .next()
                    .unwrap_or_default();
                if segment.contains(['/', '\\', '@']) {
                    continue;
                }
            } else if !(prev.is_whitespace() || "([{,，:：;；!?！？".contains(prev)) {
                continue;
            }
            if prev == ':' && SCHEME.is_match(before) {
                continue;
            }
        }
        let name = if let Some(trimmed) = name.strip_suffix('.') {
            if trimmed.is_empty() || trimmed.ends_with('.') {
                continue;
            }
            trimmed
        } else {
            if text[pos..]
                .chars()
                .next()
                .is_some_and(|c| !c.is_whitespace() && !")]},!?:;，：；！？。".contains(c))
            {
                continue;
            }
            name
        };
        out.push(Token {
            start: part.start(),
            name,
        });
    }
    out
}

fn mode(name: &str) -> Option<&'static str> {
    match name.to_ascii_lowercase().as_str() {
        "plan" => Some("plan"),
        "grill-me" => Some("grill"),
        "goal" => Some("goal"),
        _ => None,
    }
}

pub(crate) fn parse_mode(text: &str) -> HarnessResult<(&'static str, String)> {
    let text = text.trim();
    let mut modes = tokens(text)
        .into_iter()
        .filter_map(|t| Some((mode(t.name)?, t)));
    let Some((command, token)) = modes.next() else {
        return Ok(("normal", text.to_owned()));
    };
    if modes.next().is_some() {
        return Err(HarnessError::new(
            "一条消息只能使用一个模式指令（/plan、/grill-me 或 /goal）。",
        ));
    }
    let mut end = token.start + 1 + token.name.len();
    if text[end..].starts_with([' ', '\t']) {
        end += 1;
    }
    let cleaned = format!("{}{}", &text[..token.start], &text[end..]);
    Ok((command, cleaned.trim().to_owned()))
}

pub(crate) fn selected_skills<'a>(text: &str, enabled: &'a [Value]) -> Vec<&'a str> {
    let names: Vec<_> = enabled.iter().filter_map(|s| s["name"].as_str()).collect();
    let mut selected = Vec::new();
    for token in tokens(text) {
        if mode(token.name).is_some()
            || matches!(
                token.name.to_ascii_lowercase().as_str(),
                "btw" | "compact" | "skills" | "models" | "tasks"
            )
        {
            continue;
        }
        if let Some(name) = names
            .iter()
            .copied()
            .find(|n| *n == token.name)
            .or_else(|| {
                names
                    .iter()
                    .copied()
                    .find(|n| n.eq_ignore_ascii_case(token.name))
            })
        {
            if !selected.contains(&name) {
                selected.push(name);
            }
        }
    }
    selected
}
