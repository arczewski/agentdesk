//! Git integration via the `git` executable (no libgit2).

use crate::json::Json;
use crate::jobj;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

pub struct Out {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

pub fn cmd(root: &Path) -> Command {
    let mut c = Command::new("git");
    c.current_dir(root)
        .arg("-c")
        .arg("core.quotepath=false")
        .arg("-c")
        .arg("color.ui=never")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_EDITOR", ":")
        .env("GIT_MERGE_AUTOEDIT", "no")
        .stdin(Stdio::null());
    c
}

pub fn run_env(root: &Path, args: &[&str], env: &[(&str, String)]) -> Out {
    let mut c = cmd(root);
    c.args(args);
    for (k, v) in env {
        c.env(k, v);
    }
    match c.output() {
        Ok(o) => Out {
            code: o.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&o.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&o.stderr).into_owned(),
        },
        Err(e) => Out { code: -1, stdout: String::new(), stderr: format!("failed to run git: {}", e) },
    }
}

pub fn run(root: &Path, args: &[&str]) -> Out {
    run_env(root, args, &[])
}

/// stdout on success, combined output as error otherwise.
pub fn ok(root: &Path, args: &[&str]) -> Result<String, String> {
    let o = run(root, args);
    if o.code == 0 {
        Ok(o.stdout)
    } else {
        Err(format!("git {}: {}{}", args.join(" "), o.stderr.trim(), if o.stdout.trim().is_empty() { String::new() } else { format!("\n{}", o.stdout.trim()) }))
    }
}

pub fn out_json(o: &Out) -> Json {
    jobj! {"ok" => o.code == 0, "code" => o.code, "stdout" => &o.stdout, "stderr" => &o.stderr}
}

pub fn toplevel(dir: &Path) -> Option<PathBuf> {
    let o = run(dir, &["rev-parse", "--show-toplevel"]);
    if o.code == 0 {
        let p = PathBuf::from(o.stdout.trim());
        Some(p.canonicalize().unwrap_or(p))
    } else {
        None
    }
}

pub fn git_dir(root: &Path) -> Option<PathBuf> {
    let o = run(root, &["rev-parse", "--absolute-git-dir"]);
    if o.code == 0 {
        Some(PathBuf::from(o.stdout.trim()))
    } else {
        None
    }
}

pub fn current_branch(root: &Path) -> String {
    let o = run(root, &["symbolic-ref", "--short", "-q", "HEAD"]);
    if o.code == 0 {
        o.stdout.trim().to_string()
    } else {
        let h = run(root, &["rev-parse", "--short", "HEAD"]);
        if h.code == 0 {
            format!("(detached {})", h.stdout.trim())
        } else {
            String::new()
        }
    }
}

/// Best guess for the base branch of a review: setting > origin/HEAD > main/master.
pub fn default_base(root: &Path, configured: &str) -> String {
    if !configured.trim().is_empty() {
        return configured.trim().to_string();
    }
    let o = run(root, &["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"]);
    if o.code == 0 && !o.stdout.trim().is_empty() {
        return o.stdout.trim().to_string();
    }
    for b in ["main", "master", "develop", "trunk"] {
        if run(root, &["rev-parse", "--verify", "-q", b]).code == 0 {
            return b.to_string();
        }
    }
    "HEAD".to_string()
}

pub fn status(root: &Path) -> Json {
    let o = run(root, &["status", "--porcelain=v1", "-z", "-b", "--untracked-files=all"]);
    if o.code != 0 {
        return jobj! {"isRepo" => false, "error" => o.stderr.trim()};
    }
    let mut branch = String::new();
    let mut upstream = String::new();
    let (mut ahead, mut behind) = (0i64, 0i64);
    let mut files = Vec::new();
    let mut conflicted = Vec::new();
    let mut parts = o.stdout.split('\0').peekable();
    while let Some(p) = parts.next() {
        if p.is_empty() {
            continue;
        }
        if let Some(h) = p.strip_prefix("## ") {
            let (names, track) = match h.find(" [") {
                Some(i) => (&h[..i], &h[i + 2..h.len().saturating_sub(1)]),
                None => (h, ""),
            };
            match names.split_once("...") {
                Some((b, u)) => {
                    branch = b.to_string();
                    upstream = u.to_string();
                }
                None => branch = names.trim_start_matches("No commits yet on ").to_string(),
            }
            for t in track.split(", ") {
                if let Some(n) = t.strip_prefix("ahead ") {
                    ahead = n.parse().unwrap_or(0);
                }
                if let Some(n) = t.strip_prefix("behind ") {
                    behind = n.parse().unwrap_or(0);
                }
            }
            continue;
        }
        if p.len() < 4 {
            continue;
        }
        let x = &p[0..1];
        let y = &p[1..2];
        let path = &p[3..];
        let mut orig = String::new();
        if x == "R" || x == "C" {
            orig = parts.next().unwrap_or("").to_string();
        }
        let xy = &p[0..2];
        let is_conflict = matches!(xy, "DD" | "AU" | "UD" | "UA" | "DU" | "AA" | "UU");
        if is_conflict {
            conflicted.push(Json::from(path));
        }
        files.push(jobj! {"path" => path, "index" => x, "work" => y, "orig" => orig, "conflict" => is_conflict});
    }
    if branch == "HEAD (no branch)" {
        branch = current_branch(root);
    }
    let gd = git_dir(root);
    let has = |n: &str| gd.as_ref().map(|d| d.join(n).exists()).unwrap_or(false);
    let rebasing = has("rebase-merge") || has("rebase-apply");
    let state = if rebasing {
        "rebasing"
    } else if has("MERGE_HEAD") {
        "merging"
    } else if has("CHERRY_PICK_HEAD") {
        "cherry-picking"
    } else if has("REVERT_HEAD") {
        "reverting"
    } else {
        ""
    };
    let head = run(root, &["rev-parse", "--short", "HEAD"]).stdout.trim().to_string();
    jobj! {
        "isRepo" => true, "branch" => branch, "upstream" => upstream, "ahead" => ahead, "behind" => behind,
        "head" => head, "files" => files, "conflicted" => conflicted, "state" => state,
    }
}

pub fn branches(root: &Path) -> Json {
    let fmt = "%(refname)%1f%(refname:short)%1f%(objectname:short)%1f%(upstream:short)%1f%(upstream:track)%1f%(committerdate:relative)%1f%(subject)%1f%(HEAD)";
    let o = run(root, &["for-each-ref", &format!("--format={}", fmt), "--sort=-committerdate", "refs/heads", "refs/remotes"]);
    let mut local = Vec::new();
    let mut remote = Vec::new();
    for l in o.stdout.lines() {
        let f: Vec<&str> = l.split('\x1f').collect();
        if f.len() < 8 {
            continue;
        }
        if f[0].ends_with("/HEAD") {
            continue;
        }
        let b = jobj! {
            "ref" => f[0], "name" => f[1], "hash" => f[2], "upstream" => f[3], "track" => f[4],
            "date" => f[5], "subject" => f[6], "current" => f[7] == "*",
        };
        if f[0].starts_with("refs/heads/") {
            local.push(b);
        } else {
            remote.push(b);
        }
    }
    let tags = run(root, &["tag", "--sort=-creatordate"]).stdout.lines().take(200).map(Json::from).collect::<Vec<_>>();
    jobj! {"local" => local, "remote" => remote, "tags" => tags, "current" => current_branch(root)}
}

pub fn graph(root: &Path, limit: usize, all: bool) -> Json {
    let n = format!("-n{}", limit.clamp(10, 5000));
    let fmt = "--format=%x1f%H%x1f%h%x1f%D%x1f%an%x1f%ar%x1f%s%x1f%P";
    let mut args = vec!["log", "--graph", "--date-order", fmt, n.as_str()];
    if all {
        args.push("--all");
    }
    let o = run(root, &args);
    let mut rows = Vec::new();
    for l in o.stdout.lines() {
        match l.split_once('\x1f') {
            Some((g, rest)) => {
                let f: Vec<&str> = rest.split('\x1f').collect();
                rows.push(jobj! {
                    "graph" => g, "hash" => f.first().copied().unwrap_or(""), "short" => f.get(1).copied().unwrap_or(""),
                    "refs" => f.get(2).copied().unwrap_or(""), "author" => f.get(3).copied().unwrap_or(""),
                    "date" => f.get(4).copied().unwrap_or(""), "subject" => f.get(5).copied().unwrap_or(""),
                    "parents" => f.get(6).copied().unwrap_or(""),
                });
            }
            None => rows.push(jobj! {"graph" => l}),
        }
    }
    jobj! {"rows" => rows, "error" => if o.code != 0 { o.stderr.trim().to_string() } else { String::new() }}
}

pub fn worktrees(root: &Path) -> Json {
    let o = run(root, &["worktree", "list", "--porcelain"]);
    let mut out = Vec::new();
    let mut cur = Json::obj();
    for l in o.stdout.lines().chain(std::iter::once("")) {
        if l.is_empty() {
            if !cur.get("path").is_null() {
                out.push(std::mem::replace(&mut cur, Json::obj()));
            }
            continue;
        }
        let (k, v) = l.split_once(' ').unwrap_or((l, ""));
        match k {
            "worktree" => {
                let p = PathBuf::from(v);
                cur.set("path", p.canonicalize().unwrap_or(p).to_string_lossy().into_owned());
            }
            "HEAD" => cur.set("head", &v[..v.len().min(10)]),
            "branch" => cur.set("branch", v.trim_start_matches("refs/heads/")),
            "detached" => cur.set("detached", true),
            "bare" => cur.set("bare", true),
            "locked" => cur.set("locked", true),
            "prunable" => cur.set("prunable", true),
            _ => {}
        }
    }
    Json::Arr(out)
}

/// Unified diff text for a single file (or all files when path is empty).
pub fn diff(root: &Path, mode: &str, path: &str, base: &str, untracked: bool, context: u32) -> Result<String, String> {
    let u = format!("-U{}", context.min(100000));
    if untracked && !path.is_empty() {
        let o = run(root, &["diff", "--no-color", "--no-ext-diff", &u, "--no-index", "--", "/dev/null", path]);
        return if o.code <= 1 { Ok(o.stdout) } else { Err(o.stderr) };
    }
    let mut args: Vec<&str> = vec!["diff", "--no-color", "--no-ext-diff", "-M", &u];
    match mode {
        "staged" => args.push("--cached"),
        "head" => args.push("HEAD"),
        "base" => args.push(base), // base vs working tree (includes uncommitted work)
        "range" => args.push(base), // base = "a...b" or "a..b"
        _ => {}
    }
    args.push("--");
    if !path.is_empty() {
        args.push(path);
    }
    let o = run(root, &args);
    if o.code == 0 {
        Ok(o.stdout)
    } else {
        Err(o.stderr)
    }
}

/// Files changed between base and working tree, plus untracked files.
pub fn changed_vs(root: &Path, base: &str) -> Json {
    let mut out = Vec::new();
    let o = run(root, &["diff", "--name-status", "-z", "-M", base, "--"]);
    let mut it = o.stdout.split('\0').filter(|s| !s.is_empty());
    while let Some(st) = it.next() {
        let status = &st[..1];
        let (path, orig) = if status == "R" || status == "C" {
            let a = it.next().unwrap_or("");
            let b = it.next().unwrap_or("");
            (b.to_string(), a.to_string())
        } else {
            (it.next().unwrap_or("").to_string(), String::new())
        };
        out.push(jobj! {"path" => path, "status" => status, "orig" => orig});
    }
    let u = run(root, &["ls-files", "--others", "--exclude-standard", "-z"]);
    for p in u.stdout.split('\0').filter(|s| !s.is_empty()) {
        out.push(jobj! {"path" => p, "status" => "?", "orig" => ""});
    }
    let err = if o.code != 0 { o.stderr.trim().to_string() } else { String::new() };
    jobj! {"files" => out, "error" => err}
}

pub fn name_status(root: &Path, range: &str) -> Json {
    let o = run(root, &["diff", "--name-status", "-z", "-M", range, "--"]);
    let mut out = Vec::new();
    let mut it = o.stdout.split('\0').filter(|s| !s.is_empty());
    while let Some(st) = it.next() {
        let status = &st[..1];
        if status == "R" || status == "C" {
            let a = it.next().unwrap_or("");
            let b = it.next().unwrap_or("");
            out.push(jobj! {"path" => b, "orig" => a, "status" => status});
        } else {
            out.push(jobj! {"path" => it.next().unwrap_or(""), "status" => status, "orig" => ""});
        }
    }
    jobj! {"files" => out, "error" => if o.code != 0 { o.stderr.trim().to_string() } else { String::new() }}
}

pub fn commits(root: &Path, range: &str) -> Json {
    let o = run(root, &["log", "--reverse", "--format=%H%x1f%h%x1f%an%x1f%ar%x1f%s", range]);
    let list: Vec<Json> = o
        .stdout
        .lines()
        .map(|l| {
            let f: Vec<&str> = l.split('\x1f').collect();
            jobj! {"hash" => f.first().copied().unwrap_or(""), "short" => f.get(1).copied().unwrap_or(""),
                   "author" => f.get(2).copied().unwrap_or(""), "date" => f.get(3).copied().unwrap_or(""),
                   "subject" => f.get(4).copied().unwrap_or("")}
        })
        .collect();
    jobj! {"commits" => list, "error" => if o.code != 0 { o.stderr.trim().to_string() } else { String::new() }}
}

pub fn valid_ref(r: &str) -> bool {
    !r.is_empty()
        && !r.starts_with('-')
        && r.len() < 512
        && !r.chars().any(|c| c.is_control() || c == ' ')
}

/// Parse `git diff --numstat -z` output into path -> (added, deleted); binary files give (-1, -1).
fn numstat(out: &str) -> std::collections::HashMap<String, (i64, i64)> {
    let mut m = std::collections::HashMap::new();
    let mut it = out.split('\0');
    while let Some(rec) = it.next() {
        if rec.is_empty() {
            continue;
        }
        let mut f = rec.splitn(3, '\t');
        let a = f.next().unwrap_or("");
        let d = f.next().unwrap_or("");
        let mut path = f.next().unwrap_or("").to_string();
        if path.is_empty() {
            // rename: "a\td\t\0old\0new"
            let _old = it.next();
            path = it.next().unwrap_or("").to_string();
        }
        let n = |x: &str| x.parse::<i64>().unwrap_or(-1);
        m.insert(path, (n(a), n(d)));
    }
    m
}

/// Everything the compare view needs. `to` empty = working tree (incl. uncommitted + untracked).
pub fn compare(root: &Path, from: &str, to: &str, dots: u8) -> Json {
    let (files_json, stat) = if to.is_empty() {
        let fj = changed_vs(root, from);
        let st = run(root, &["diff", "--numstat", "-z", "-M", from, "--"]).stdout;
        (fj, st)
    } else {
        let range = format!("{}{}{}", from, if dots == 2 { ".." } else { "..." }, to);
        let fj = name_status(root, &range);
        let st = run(root, &["diff", "--numstat", "-z", "-M", &range, "--"]).stdout;
        (fj, st)
    };
    let counts = numstat(&stat);
    let (mut adds, mut dels) = (0i64, 0i64);
    let mut files = Vec::new();
    for f in files_json.get("files").items() {
        let mut f = f.clone();
        let p = f.get("path").str().to_string();
        let (a, d) = counts.get(&p).copied().unwrap_or_else(|| {
            if f.get("status").str() == "?" {
                let lines = std::fs::read(root.join(&p)).map(|b| if b.contains(&0) { -1 } else { b.iter().filter(|c| **c == b'\n').count() as i64 }).unwrap_or(0);
                (lines, 0)
            } else {
                (0, 0)
            }
        });
        if a > 0 {
            adds += a;
        }
        if d > 0 {
            dels += d;
        }
        f.set("add", a);
        f.set("del", d);
        files.push(f);
    }
    let head = |r: &str| run(root, &["rev-parse", "--short", r]).stdout.trim().to_string();
    let to_ref = if to.is_empty() { "HEAD" } else { to };
    let merge_base = run(root, &["merge-base", from, to_ref]).stdout.trim().chars().take(10).collect::<String>();
    let log_range = if dots == 2 && !to.is_empty() { format!("{}..{}", from, to_ref) } else { format!("{}..{}", if merge_base.is_empty() { from.to_string() } else { merge_base.clone() }, to_ref) };
    let commits = commits(root, &log_range).get("commits").clone();
    jobj! {
        "from" => from, "to" => to, "dots" => dots as i64,
        "fromHash" => head(from), "toHash" => if to.is_empty() { String::new() } else { head(to) },
        "mergeBase" => merge_base, "files" => files, "add" => adds, "del" => dels,
        "commits" => commits, "error" => files_json.get("error").str(),
    }
}
