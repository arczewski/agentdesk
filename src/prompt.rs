//! Building $PROMPT: templates + comments + history + named prompts + steering.

use crate::config;
use crate::json::Json;
use crate::store::Store;
use crate::util::{self, QuoteStyle};
use std::collections::HashMap;
use std::path::Path;

pub type Vars = HashMap<String, String>;

fn lookup_var(name: &str, vars: &Vars, settings: &Json, depth: u32) -> Option<String> {
    if let Some(v) = vars.get(name) {
        return Some(v.clone());
    }
    // $<NAME>_PROMPT injects a named prompt (itself expanded, max 4 levels deep)
    if name.len() > "_PROMPT".len() && name.ends_with("_PROMPT") {
        for p in settings.get("prompts").items() {
            if config::prompt_var(p.get("name").str()) == name {
                let content = p.get("content").str();
                if depth >= 4 {
                    return Some(content.to_string());
                }
                return Some(util::expand_vars(content, &|n| lookup_var(n, vars, settings, depth + 1), None));
            }
        }
    }
    None
}

/// Plain text expansion for prompt templates.
pub fn expand(template: &str, vars: &Vars, settings: &Json) -> String {
    util::expand_vars(template, &|n| lookup_var(n, vars, settings, 0), None)
}

/// Shell-quoted expansion for command templates.
pub fn expand_command(template: &str, vars: &Vars, settings: &Json, style: QuoteStyle) -> String {
    util::expand_vars(template, &|n| lookup_var(n, vars, settings, 0), Some(style))
}

pub fn steering_for(settings: &Json, context: &str) -> Vec<String> {
    settings
        .get("steering")
        .items()
        .iter()
        .filter(|s| s.get("enabled").bool_or(true))
        .filter(|s| {
            let ctx = s.get("contexts").items();
            ctx.is_empty() || ctx.iter().any(|c| c.str() == context)
        })
        .map(|s| s.get("text").str().trim().to_string())
        .filter(|t| !t.is_empty())
        .collect()
}

/// Steering is always appended at the end of $PROMPT.
pub fn with_steering(prompt: &str, settings: &Json, context: &str) -> String {
    let st = steering_for(settings, context);
    let mut p = collapse_blank(prompt.trim_end());
    if !st.is_empty() {
        p.push_str("\n\n## Steering (always follow these project rules)\n");
        for s in st {
            p.push_str("- ");
            p.push_str(&s.replace('\n', "\n  "));
            p.push('\n');
        }
    }
    p
}

fn collapse_blank(s: &str) -> String {
    let mut out = String::new();
    let mut blanks = 0;
    for l in s.lines() {
        if l.trim().is_empty() {
            blanks += 1;
            if blanks > 1 {
                continue;
            }
        } else {
            blanks = 0;
        }
        out.push_str(l);
        out.push('\n');
    }
    out.trim_end().to_string()
}

/// Numbered lines around `line..=end` with a `>` marker, from file text.
pub fn snippet_from_text(text: &str, line: i64, end: i64) -> String {
    let end = end.max(line);
    let lines: Vec<&str> = text.lines().collect();
    let from = (line - 3).max(1) as usize;
    let to = ((end + 2) as usize).min(lines.len());
    let mut out = String::new();
    for n in from..=to {
        if let Some(l) = lines.get(n - 1) {
            let mark = if (n as i64) >= line && (n as i64) <= end { ">" } else { " " };
            out.push_str(&format!("{}{:>5} | {}\n", mark, n, l));
        }
    }
    out
}

fn snippet(root: &Path, c: &Json) -> String {
    let stored = c.get("snippet").str();
    // comments on old lines or on another ref (compare views) keep the snippet captured when added
    if c.get("side").str() == "old" || !c.get("ref").str().is_empty() {
        return stored.to_string();
    }
    let line = c.get("line").i64();
    let end = c.get("endLine").i64().max(line);
    if line <= 0 {
        return stored.to_string();
    }
    let p = root.join(c.get("file").str());
    let Ok(text) = std::fs::read_to_string(&p) else { return stored.to_string() };
    let lines: Vec<&str> = text.lines().collect();
    let from = (line - 3).max(1) as usize;
    let to = ((end + 2) as usize).min(lines.len());
    let mut out = String::new();
    for n in from..=to {
        if let Some(l) = lines.get(n - 1) {
            let mark = if (n as i64) >= line && (n as i64) <= end { ">" } else { " " };
            out.push_str(&format!("{}{:>5} | {}\n", mark, n, l));
        }
    }
    out
}

fn loc(c: &Json) -> String {
    let mut s = c.get("file").str().to_string();
    let l = c.get("line").i64();
    if l > 0 {
        s.push_str(&format!(":{}", l));
        let e = c.get("endLine").i64();
        if e > l {
            s.push_str(&format!("-{}", e));
        }
    }
    let r = c.get("ref").str();
    if c.get("side").str() == "old" {
        s.push_str(&format!(" (line in the {} version)", if r.is_empty() { "base/old" } else { "base" }));
    } else if !r.is_empty() {
        s.push_str(&format!(" @ {}", r));
    }
    s
}

/// The comparison a review session looks at: (from, to, dots); empty `to` = working tree.
pub fn compare_spec(session: &Json, default_base: &str) -> (String, String, u8) {
    let c = session.get("compare");
    let from = if !c.get("from").str().is_empty() {
        c.get("from").str().to_string()
    } else if !session.get("base").str().is_empty() {
        session.get("base").str().to_string()
    } else {
        default_base.to_string()
    };
    let dots = if c.get("dots").i64() == 2 { 2 } else { 3 };
    (from, c.get("to").str().to_string(), dots)
}

pub fn compare_label(from: &str, to: &str, dots: u8) -> String {
    if to.is_empty() {
        format!("{} → working tree", from)
    } else {
        format!("{}{}{}", from, if dots == 2 { ".." } else { "..." }, to)
    }
}

/// "## What to review" block injected into review/fix prompts ($COMPARE).
pub fn compare_text(cmp: &Json, branch: &str) -> String {
    let from = cmp.get("from").str();
    let to = cmp.get("to").str();
    let dots = if cmp.get("dots").i64() == 2 { 2u8 } else { 3u8 };
    let mut s = String::from("## What to review\n");
    if to.is_empty() {
        s.push_str(&format!(
            "Compare `{from}` with the working tree of `{branch}`: everything that differs between `{from}` and the files on disk, including uncommitted and untracked work.\nSee it with `git diff {from}` (plus `git status` for untracked files; `git diff {from}...HEAD` shows only the committed part).\n"
        ));
    } else {
        let range = format!("{}{}{}", from, if dots == 2 { ".." } else { "..." }, to);
        let what = if dots == 2 {
            format!("the full difference between `{from}` and `{to}`")
        } else {
            format!("the changes made on `{to}` since it diverged from `{from}` (merge base {})", cmp.get("mergeBase").str())
        };
        s.push_str(&format!("Compare `{to}` against `{from}`: {what}.\nSee it with `git diff {range}` (add `--stat` for an overview).\n"));
        if to == branch {
            s.push_str(&format!("`{to}` is the checked-out branch, so the files on disk show its version (plus any uncommitted edits).\n"));
        } else {
            s.push_str(&format!("The working tree is checked out on `{branch}`, not `{to}`: read `{to}`'s files with `git show {to}:<path>` and do not switch branches.\n"));
        }
    }
    let files = cmp.get("files").items();
    if !files.is_empty() {
        s.push_str(&format!("\nChanged files ({}, +{} −{}):\n", files.len(), cmp.get("add").i64(), cmp.get("del").i64()));
        for f in files.iter().take(300) {
            let st = if f.get("status").str() == "?" { "A" } else { f.get("status").str() };
            let counts = if f.get("add").i64() < 0 { " (binary)".to_string() } else { format!(" (+{} −{})", f.get("add").i64(), f.get("del").i64()) };
            if f.get("orig").str().is_empty() {
                s.push_str(&format!("{}  {}{}\n", st, f.get("path").str(), counts));
            } else {
                s.push_str(&format!("{}  {} → {}{}\n", st, f.get("orig").str(), f.get("path").str(), counts));
            }
        }
        if files.len() > 300 {
            s.push_str(&format!("… and {} more\n", files.len() - 300));
        }
    } else {
        s.push_str("\n(no changed files)\n");
    }
    let shown = if to.is_empty() { "working tree".to_string() } else { format!("`{}`", to) };
    s.push_str(&format!("\nLine numbers in the review comments refer to the {shown} version of each file unless marked as base/old lines.\n"));
    s
}

/// Comments that go into this action's prompt.
pub fn select_comments<'a>(session: &'a Json, action: &str) -> Vec<&'a Json> {
    session
        .get("comments")
        .items()
        .iter()
        .filter(|c| {
            let author = c.get("author").str();
            let st = c.get("status").str();
            match action {
                "fix" => (author == "user" && st == "open") || (author == "agent" && st == "accepted"),
                _ => author == "user" && st == "open",
            }
        })
        .collect()
}

pub fn format_comments(root: &Path, comments: &[&Json], action: &str) -> String {
    if comments.is_empty() {
        return String::new();
    }
    let title = match action {
        "fix" => "Review comments to address",
        "review" => "Comments from the human reviewer (verify each one, explain and extend where relevant)",
        _ => "Comments from the human reviewer",
    };
    let mut s = format!("## {} ({})\n", title, comments.len());
    for (i, c) in comments.iter().enumerate() {
        let who = if c.get("author").str() == "agent" { "agent finding accepted by the human" } else { "human reviewer" };
        s.push_str(&format!("\n### {}. {} [{}]\n", i + 1, loc(c), who));
        let sn = snippet(root, c);
        if !sn.trim().is_empty() {
            s.push_str("```\n");
            s.push_str(&sn);
            if !sn.ends_with('\n') {
                s.push('\n');
            }
            s.push_str("```\n");
        }
        s.push_str(c.get("text").str().trim());
        s.push('\n');
        for r in c.get("replies").items() {
            s.push_str(&format!("  ↳ {}: {}\n", r.get("author").str(), r.get("text").str()));
        }
    }
    s
}

/// What the agent said in a round: response file summary, else cleaned terminal output.
pub fn round_response(store: &Store, sid: &str, round: &Json, max: usize) -> String {
    let resp = round.get("response");
    if !resp.get("summary").str().is_empty() {
        let mut s = resp.get("summary").str().to_string();
        for c in resp.get("comments").items() {
            s.push_str(&format!("\n- {}: {}", loc(c), c.get("text").str()));
        }
        return util::head(&s, max);
    }
    if !resp.get("text").str().is_empty() {
        return util::head(resp.get("text").str(), max);
    }
    let log = store.read_file(sid, round.get("logFile").str()).unwrap_or_default();
    if log.is_empty() {
        return "(no response recorded)".into();
    }
    format!("(terminal output, cleaned)\n{}", util::tail(&util::clean_terminal_text(&log), max))
}

pub fn format_history(store: &Store, session: &Json, max: usize) -> String {
    let rounds = session.get("rounds").items();
    if rounds.is_empty() {
        return String::new();
    }
    let sid = session.get("id").str();
    let per = (max / rounds.len().max(1)).max(800);
    let mut s = String::from("## History of this session (previous rounds)\n");
    for r in rounds {
        s.push_str(&format!(
            "\n### Round {} — {} ({}; exit code {})\n",
            r.get("n").i64(),
            r.get("action").str(),
            r.get("started").str(),
            if r.get("exitCode").is_null() { "still running".into() } else { r.get("exitCode").i64().to_string() }
        ));
        if !r.get("details").str().is_empty() {
            s.push_str(&format!("Task details: {}\n", r.get("details").str()));
        }
        if !r.get("compare").get("from").str().is_empty() {
            let c = r.get("compare");
            s.push_str(&format!("Compared: {}\n", compare_label(c.get("from").str(), c.get("to").str(), if c.get("dots").i64() == 2 { 2 } else { 3 })));
        }
        s.push_str("Agent response:\n");
        s.push_str(&round_response(store, sid, r, per));
        s.push('\n');
    }
    let prev: Vec<&Json> = session.get("comments").items().iter().filter(|c| c.get("status").str() != "open" || c.get("author").str() == "agent").collect();
    if !prev.is_empty() {
        s.push_str("\n### Status of earlier comments and findings\n");
        for c in prev {
            let st = c.get("status").str();
            let note = match (c.get("author").str(), st) {
                ("agent", "rejected") => " — REJECTED by the human: do not raise this again unless there is new evidence",
                ("agent", "accepted") => " — accepted by the human",
                ("agent", "pending") => " — not yet triaged by the human",
                (_, "resolved") => " — resolved",
                _ => "",
            };
            s.push_str(&format!("- [{} / {}] {}: {}{}\n", c.get("author").str(), st, loc(c), c.get("text").str().trim(), note));
        }
    }
    util::head(&s, max)
}

/// Text for $SESSIONS in the adapt prompt.
pub fn format_sessions(store: &Store, sessions: &[Json], max: usize) -> String {
    if sessions.is_empty() {
        return "(no previous sessions)".into();
    }
    let per = (max / sessions.len()).max(1000);
    let mut out = String::new();
    for s in sessions {
        let sid = s.get("id").str();
        let mut b = format!(
            "\n## Session \"{}\" ({}, created {}, id {})\n",
            s.get("title").str(),
            s.get("kind").str(),
            s.get("created").str(),
            sid
        );
        if !s.get("details").str().is_empty() {
            b.push_str(&format!("Task: {}\n", s.get("details").str()));
        }
        let rounds: Vec<String> = s.get("rounds").items().iter().map(|r| r.get("action").str().to_string()).collect();
        b.push_str(&format!("Rounds: {}\n", if rounds.is_empty() { "none".into() } else { rounds.join(", ") }));
        let human: Vec<&Json> = s.get("comments").items().iter().filter(|c| c.get("author").str() == "user").collect();
        if !human.is_empty() {
            b.push_str("Human comments:\n");
            for c in human {
                b.push_str(&format!("- [{}] {}: {}\n", c.get("status").str(), loc(c), c.get("text").str().trim()));
            }
        }
        let agent: Vec<&Json> = s.get("comments").items().iter().filter(|c| c.get("author").str() == "agent").collect();
        if !agent.is_empty() {
            b.push_str("Agent findings and the human's verdict:\n");
            for c in agent {
                b.push_str(&format!("- [{}] {}: {}\n", c.get("status").str(), loc(c), c.get("text").str().trim()));
            }
        }
        for r in s.get("rounds").items() {
            b.push_str(&format!("Agent summary (round {} {}): {}\n", r.get("n").i64(), r.get("action").str(), round_response(store, sid, r, 1500)));
        }
        out.push_str(&util::head(&b, per));
    }
    util::head(&out, max)
}

pub fn format_steering_list(settings: &Json) -> String {
    let st = settings.get("steering").items();
    if st.is_empty() {
        return "(empty)".into();
    }
    st.iter()
        .map(|s| {
            let ctx: Vec<String> = config::str_list(s.get("contexts"));
            format!(
                "- [id: {}] ({}; contexts: {}{}) {}",
                s.get("id").str(),
                s.get("scope").str(),
                if ctx.is_empty() { "all".into() } else { ctx.join(",") },
                if s.get("enabled").bool_or(true) { "" } else { "; disabled" },
                s.get("text").str()
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Tolerant parse of an agent response file (allows ```json fences / prose around).
pub fn parse_response(text: &str) -> Json {
    if let Ok(v) = Json::parse(text.trim()) {
        if v.is_obj() {
            return v;
        }
    }
    if let (Some(a), Some(b)) = (text.find('{'), text.rfind('}')) {
        if a < b {
            if let Ok(v) = Json::parse(&text[a..=b]) {
                if v.is_obj() {
                    return v;
                }
            }
        }
    }
    crate::jobj! {"text" => text.trim()}
}
