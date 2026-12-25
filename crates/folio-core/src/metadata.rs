use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    sync::{Arc, LazyLock},
};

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
    #[serde(default)]
    pub tasks: Vec<TaskItem>,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TaskItem {
    pub line_number: usize,
    pub checked: bool,
    pub text: String,
    #[serde(
        serialize_with = "str::serialize",
        deserialize_with = "deserialize_title"
    )]
    pub section_title: Arc<str>,
}

fn deserialize_title<'de, D: serde::Deserializer<'de>>(de: D) -> Result<Arc<str>, D::Error> {
    String::deserialize(de).map(Into::into)
}
static TAG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|[\s(（\[【,，、。;；:：>])#([\p{L}\p{M}\p{N}_-]+(?:/[\p{L}\p{M}\p{N}_-]+)*)")
        .unwrap()
});
static LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[\[([^\[\]\n]+)\]\]").unwrap());
static URL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)(?:https?://|www\.)\S+").unwrap());
static TASK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\[([ xX])\]\s+(\S.*)$").unwrap());
pub(crate) fn inline(line: &str) -> String {
    let mut rest = line;
    let mut out = String::new();
    while let Some(i) = rest.find('`') {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        let n = rest.bytes().take_while(|&x| x == b'`').count();
        let delimiter = &rest[..n];
        rest = &rest[n..];
        if let Some((_, after)) = rest.split_once(delimiter) {
            // Keep byte offsets stable for link rewriting in imported documents.
            out.extend(std::iter::repeat_n(' ', n + rest.len() - after.len()));
            rest = after;
        } else {
            out.push_str(delimiter)
        }
    }
    out.push_str(rest);
    out
}

fn frontmatter_block(text: &str) -> Option<(&str, usize)> {
    if let Some(rest) = text
        .strip_prefix("---\n")
        .or_else(|| text.strip_prefix("---\r\n"))
    {
        let mut end = 0;
        for line in rest.split_inclusive('\n') {
            if matches!(line.trim_end(), "---" | "...") {
                return Some((&rest[..end], text.len() - rest.len() + end + line.len()));
            }
            end += line.len();
        }
    }
    None
}

fn frontmatter(block: Option<(&str, usize)>) -> (Value, usize) {
    if let Some((yaml, end)) = block
        && let Ok(value) = serde_yaml_ng::from_str::<Value>(yaml)
        && value.is_object()
    {
        return (value, end);
    }
    (json!({}), 0)
}

fn fenced(line: &str, fence: &mut Option<(char, usize)>) -> bool {
    let l = line.trim_start_matches([' ', '\t']);
    if let Some((c, n)) = *fence {
        if l.chars().take_while(|&x| x == c).count() >= n
            && l.trim_start_matches(c)
                .trim_end_matches([' ', '\t'])
                .is_empty()
        {
            *fence = None;
        }
        return true;
    }
    if let Some(c @ ('`' | '~')) = l.chars().next() {
        let n = l.chars().take_while(|&x| x == c).count();
        if n >= 3 {
            *fence = Some((c, n));
            return true;
        }
    }
    false
}

pub(crate) fn body_start(text: &str) -> usize {
    let body = text.trim_start_matches('\u{feff}');
    text.len() - body.len() + frontmatter(frontmatter_block(body)).1
}

// Keep original byte ranges for rewriting even with UTF-8, a BOM or CRLF.
pub(crate) fn visible_body(text: &str) -> std::borrow::Cow<'_, str> {
    let body = text.trim_start_matches('\u{feff}');
    if body.len() == text.len() && !body.starts_with("---") && !body.contains(['`', '~']) {
        return text.into();
    }
    let mut visible = String::with_capacity(text.len());
    visible.extend(std::iter::repeat_n(' ', text.len() - body.len()));
    let mut fence = None;
    let (_, skip) = frontmatter(frontmatter_block(body));
    let mut offset = 0;
    for line in body.split_inclusive('\n') {
        let content = line.trim_end_matches(['\n', '\r']);
        if offset < skip || fenced(content, &mut fence) {
            visible.extend(std::iter::repeat_n(' ', content.len()));
        } else {
            visible.push_str(&inline(content));
        }
        visible.push_str(&line[content.len()..]);
        offset += line.len();
    }
    visible.into()
}

pub(crate) fn heading_title(line: &str) -> Option<&str> {
    let head = line.trim_start();
    let rest = head.trim_start_matches('#');
    let hashes = head.len() - rest.len();
    (hashes > 0 && (rest.starts_with(char::is_whitespace) || hashes >= 7))
        .then(|| rest.trim_matches([' ', '\t', '-', '#', '=']))
}

const MAX_DOC_TASKS: usize = 2000;

#[derive(Clone)]
enum Container {
    Quote,
    List(usize),
}

// Track the indentation relative to each list marker, not just the left margin.
// A fence belongs to the containers that were open on its first line.
#[derive(Clone, Default)]
pub(crate) struct MarkdownBlocks {
    containers: Vec<Container>,
    fence: Option<(char, usize)>,
    paragraph: bool,
}

fn indentation(line: &str, start: usize) -> (usize, &str) {
    let mut column = start;
    let content = line.trim_start_matches([' ', '\t']);
    for ch in line[..line.len() - content.len()].bytes() {
        column += if ch == b'\t' { 4 - column % 4 } else { 1 };
    }
    (column - start, content)
}

fn list_marker(body: &str) -> Option<usize> {
    let digits = body.bytes().take_while(u8::is_ascii_digit).count();
    match (digits, body.as_bytes().get(digits)?) {
        (0, b'-' | b'*' | b'+') | (1..=9, b'.' | b')')
            if body[digits + 1..].starts_with([' ', '\t']) =>
        {
            Some(digits + 1)
        }
        _ => None,
    }
}

// Find the trailing run once, even for deeply nested list prefixes.
fn thematic_break_suffix(body: &str) -> usize {
    let Some(marker @ ('-' | '*' | '_')) = body.trim_end_matches([' ', '\t']).chars().next_back()
    else {
        return 0;
    };
    let start = body.trim_end_matches([marker, ' ', '\t']).len();
    let suffix = &body[start..];
    if suffix.matches(marker).nth(2).is_some() {
        suffix.len()
    } else {
        0
    }
}

pub(crate) enum MarkdownLine<'a> {
    Code,
    Text,
    Item(&'a str),
}

impl MarkdownBlocks {
    // An item carries the content following the innermost list marker.
    pub(crate) fn line<'a>(&mut self, line: &'a str) -> MarkdownLine<'a> {
        use MarkdownLine::{Code, Item, Text};
        let (mut indent, mut body) = indentation(line, 0);
        let mut column = 0;
        let mut depth = 0;
        for container in &self.containers {
            match *container {
                Container::Quote if indent < 4 && body.starts_with('>') => {
                    column += indent + 1;
                    (indent, body) = indentation(&body[1..], column);
                    column += indent.min(1);
                    indent = indent.saturating_sub(1);
                }
                Container::List(width) if indent >= width || body.is_empty() => {
                    column += width;
                    indent = indent.saturating_sub(width);
                }
                _ => break,
            }
            depth += 1;
        }
        if depth < self.containers.len() {
            self.containers.truncate(depth);
            self.fence = None;
            self.paragraph = false;
        }
        if self.fence.is_some() {
            if indent < 4 {
                fenced(body, &mut self.fence);
            }
            return Code;
        }
        // A Setext underline needs a paragraph in the same container.
        if indent < 4
            && self.paragraph
            && let Some(marker @ ('-' | '=')) = body.chars().next()
            && body
                .trim_start_matches(marker)
                .trim_end_matches([' ', '\t'])
                .is_empty()
        {
            self.paragraph = false;
            return Text;
        }
        let break_len = thematic_break_suffix(body);
        let mut item = None;
        while indent < 4 {
            // A spaced thematic break such as "* * *" takes precedence over list markers.
            if break_len > 0 && body.len() <= break_len {
                self.paragraph = false;
                return Text;
            }
            if let Some(rest) = body.strip_prefix('>') {
                self.containers.push(Container::Quote);
                column += indent + 1;
                (indent, body) = indentation(rest, column);
                column += indent.min(1);
                indent = indent.saturating_sub(1);
                item = None;
            } else if let Some(width) = list_marker(body) {
                let (padding, rest) = indentation(&body[width..], column + indent + width);
                let gap = if padding > 4 { 1 } else { padding };
                let continuation = indent + width + gap;
                self.containers.push(Container::List(continuation));
                column += continuation;
                indent = padding - gap;
                body = rest;
                item = Some(body);
            } else {
                break;
            }
            self.paragraph = false;
        }
        if body.is_empty() {
            self.paragraph = false;
            return Text;
        }
        if indent >= 4 {
            return if self.paragraph { Text } else { Code };
        }
        // Backticks inside a backtick fence's info string make it an inline span.
        if !(body.starts_with("```") && body.trim_start_matches('`').contains('`'))
            && fenced(body, &mut self.fence)
        {
            self.paragraph = false;
            return Code;
        }
        self.paragraph = heading_title(body).is_none() && !body.starts_with("<!--");
        item.map_or(Text, Item)
    }
}

fn parse_tasks(text: &str, skip: usize) -> Vec<TaskItem> {
    let offset = text[..skip].lines().count();
    let mut tasks = vec![];
    let mut section_title: Arc<str> = Arc::from("");
    let mut blocks = MarkdownBlocks::default();
    for (i, line) in text[skip..].lines().enumerate() {
        let body = match blocks.line(line) {
            MarkdownLine::Code => continue,
            MarkdownLine::Text => {
                if let Some(title) = heading_title(line) {
                    section_title = Arc::from(title.chars().take(256).collect::<String>());
                }
                continue;
            }
            MarkdownLine::Item(body) => body,
        };
        if let Some(task) = TASK.captures(body) {
            tasks.push(TaskItem {
                line_number: offset + i + 1,
                checked: &task[1] != " ",
                text: task[2].trim().into(),
                section_title: section_title.clone(),
            });
            if tasks.len() == MAX_DOC_TASKS {
                break;
            }
        }
    }
    tasks
}

pub fn parse(text: &str) -> Metadata {
    for_index(text, "markdown")
}

pub(crate) fn for_index(text: &str, kind: &str) -> Metadata {
    let mut result = document_metadata(text);
    if kind == "markdown" {
        let body = text.trim_start_matches('\u{feff}');
        result.tasks = parse_tasks(body, frontmatter_block(body).map_or(0, |(_, end)| end));
    }
    result
}

pub(crate) fn document_metadata(text: &str) -> Metadata {
    let (frontmatter, skip) = frontmatter(frontmatter_block(text));
    let mut result = Metadata {
        frontmatter,
        tags: BTreeSet::new(),
        links: vec![],
        tasks: vec![],
    };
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
        if fenced(line, &mut fence) {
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
