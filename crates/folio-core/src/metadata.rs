use regex::Regex;
use serde::Serialize;
use serde_json::{Value, json};
use std::{collections::BTreeSet, sync::LazyLock};

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    pub target: String,
    pub alias: Option<String>,
    pub section: Option<String>,
    pub line_number: usize,
}
#[derive(Debug, Serialize, Clone)]
pub struct Metadata {
    pub frontmatter: Value,
    pub tags: BTreeSet<String>,
    pub links: Vec<Link>,
}
static TAG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|[\s(（\[【,，、。;；:：>])#([\p{L}\p{M}\p{N}_-]+(?:/[\p{L}\p{M}\p{N}_-]+)*)")
        .unwrap()
});
static LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[\[([^\[\]\n]+)\]\]").unwrap());
static URL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)(?:https?://|www\.)\S+").unwrap());
fn inline(line: &str) -> String {
    let mut rest = line;
    let mut out = String::new();
    while let Some(i) = rest.find('`') {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        let n = rest.bytes().take_while(|&x| x == b'`').count();
        let delimiter = &rest[..n];
        rest = &rest[n..];
        if let Some((_, after)) = rest.split_once(delimiter) {
            out.push(' ');
            rest = after;
        } else {
            out.push_str(delimiter)
        }
    }
    out.push_str(rest);
    out
}

pub fn parse(text: &str) -> Metadata {
    let mut result = Metadata {
        frontmatter: json!({}),
        tags: BTreeSet::new(),
        links: vec![],
    };
    let mut skip = 0;
    if let Some(rest) = text.strip_prefix("---\n") {
        let mut end = 0;
        for line in rest.split_inclusive('\n') {
            if matches!(line.trim_end(), "---" | "...") {
                if let Ok(v) = serde_yaml_ng::from_str::<Value>(&rest[..end])
                    && v.is_object()
                {
                    result.frontmatter = v;
                    skip = 4 + end + line.len();
                }
                break;
            }
            end += line.len();
        }
    }
    let mut tags = vec![];
    match &result.frontmatter["tags"] {
        Value::String(s) => tags.extend(s.split([',', ' ', '，'])),
        Value::Array(a) => tags.extend(a.iter().filter_map(Value::as_str)),
        _ => {}
    }
    for s in tags {
        let tag = s.trim().trim_start_matches('#');
        if !tag.is_empty() {
            result.tags.insert(tag.into());
        }
    }
    let mut fence: Option<(char, usize)> = None;
    let offset = text[..skip].lines().count();
    for (i, line) in text[skip..].lines().enumerate() {
        let l = line.trim_start();
        if let Some((c, n)) = fence {
            if l.chars().take_while(|&x| x == c).count() >= n
                && l.trim_start_matches(c).trim().is_empty()
            {
                fence = None
            }
            continue;
        }
        if l.starts_with("```") || l.starts_with("~~~") {
            let c = l.chars().next().unwrap();
            fence = Some((c, l.chars().take_while(|&x| x == c).count()));
            continue;
        }
        let visible = inline(line);
        let body = URL.replace_all(&visible, " ");
        for cap in LINK.captures_iter(&body) {
            if result.links.len() >= 500 {
                break;
            }
            let (raw, alias) = cap[1]
                .split_once('|')
                .map_or((&cap[1], None), |(a, b)| (a, Some(b.trim().into())));
            let (target, section) = raw
                .split_once('#')
                .map_or((raw, None), |(a, b)| (a, Some(b.trim().into())));
            if !target.trim().is_empty() {
                result.links.push(Link {
                    target: target.trim().into(),
                    alias,
                    section,
                    line_number: offset + i + 1,
                });
            }
        }
        for cap in TAG.captures_iter(&LINK.replace_all(&body, " ")) {
            result.tags.insert(cap[1].into());
        }
    }
    result
}
