//! HTTP routes. Every endpoint requires the per-launch token cookie, a
//! loopback Host header and (for POST) a same-origin request with X-AgentDesk.

use crate::app::{sh_path, App};
use crate::assets;
use crate::config;
use crate::git;
use crate::http::{Reply, Request, Response};
use crate::json::Json;
use crate::jobj;
use crate::prompt;
use crate::util;
use std::path::PathBuf;
use std::sync::Arc;

type R = Result<Json, String>;

const CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; \
                   connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

fn cookie_name(app: &App) -> String {
    format!("agentdesk_{}", app.port.lock().unwrap())
}

fn allowed_hosts(app: &App) -> Vec<String> {
    let port = *app.port.lock().unwrap();
    let mut v = vec![format!("127.0.0.1:{}", port), format!("localhost:{}", port)];
    v.extend(app.extra_hosts.iter().cloned());
    v
}

fn host_ok(app: &App, req: &Request) -> bool {
    let host = req.header("host");
    allowed_hosts(app).iter().any(|h| h.eq_ignore_ascii_case(host))
}

fn origin_ok(app: &App, req: &Request) -> bool {
    let o = req.header("origin");
    o.is_empty() || allowed_hosts(app).iter().any(|h| o.eq_ignore_ascii_case(&format!("http://{}", h)))
}

fn ct_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

pub fn handle(app: &Arc<App>, req: &Request) -> Reply {
    if !host_ok(app, req) {
        return Response::err(403, "forbidden host").into();
    }
    let authed = req.cookie(&cookie_name(app)).map(|c| ct_eq(&c, &app.token)).unwrap_or(false);
    if req.method == "GET" && (req.path == "/" || req.path == "/index.html") {
        if !req.q("token").is_empty() {
            if ct_eq(req.q("token"), &app.token) {
                return Response::redirect("/")
                    .with_header("Set-Cookie", &format!("{}={}; HttpOnly; SameSite=Strict; Path=/", cookie_name(app), app.token))
                    .into();
            }
            return Response::bytes(403, "text/plain", b"invalid token".to_vec()).into();
        }
        if !authed {
            return Response::bytes(403, "text/plain; charset=utf-8", b"agentdesk: open the URL printed in the console (it contains the access token).".to_vec()).into();
        }
        return Response::bytes(200, "text/html; charset=utf-8", assets::INDEX.as_bytes().to_vec())
            .with_header("Content-Security-Policy", CSP)
            .into();
    }
    if !authed {
        return Response::err(403, "not authorized").into();
    }
    if let Some(name) = req.path.strip_prefix("/static/") {
        return match assets::get(name) {
            Some((ct, body)) => Response::bytes(200, ct, body.to_vec()).into(),
            None => Response::err(404, "not found").into(),
        };
    }
    if req.method == "POST" && (!origin_ok(app, req) || req.header("x-agentdesk") != "1") {
        return Response::err(403, "cross-origin request rejected").into();
    }
    if req.path == "/api/events" {
        return Reply::Sse(app.hub.subscribe());
    }
    let b = req.json();
    let res: R = match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/api/state") => state(app),
        ("POST", "/api/worktree/switch") => worktree_switch(app, &b),
        ("POST", "/api/worktree/add") => worktree_add(app, &b),
        ("POST", "/api/worktree/remove") => worktree_remove(app, &b),

        ("GET", "/api/browse") => browse(req.q("path"), req.q("hidden") == "1"),
        ("GET", "/api/recent") => Ok(recent(app)),
        ("POST", "/api/recent/remove") => {
            app.remove_recent(b.get("path").str());
            Ok(recent(app))
        }
        ("POST", "/api/project/open") => {
            let dirty = b.get("path").str().trim();
            if dirty.is_empty() {
                return Response::err(400, "path required").into();
            }
            app.open_project(std::path::Path::new(dirty)).map(|h| jobj! {"home" => h.to_string_lossy().into_owned()})
        }
        ("GET", "/api/fs/list") => fs_list(app, req.q("path")),
        ("GET", "/api/fs/read") => fs_read(app, req.q("path")),
        ("GET", "/api/fs/stat") => fs_stat(app, req.q("path")),
        ("POST", "/api/fs/write") => fs_write(app, &b),
        ("POST", "/api/fs/create") => fs_create(app, &b),
        ("POST", "/api/fs/delete") => fs_delete(app, &b),
        ("POST", "/api/fs/rename") => fs_rename(app, &b),
        ("GET", "/api/fs/files") => fs_files(app),
        ("GET", "/api/fs/search") => fs_search(app, req.q("q"), req.q("case") == "1"),

        ("GET", "/api/git/status") => Ok(git::status(&app.root())),
        ("GET", "/api/git/diff") => git_diff(app, req),
        ("GET", "/api/git/show") => git_show(app, req.q("ref"), req.q("path")),
        ("GET", "/api/git/branches") => Ok(git::branches(&app.root())),
        ("GET", "/api/git/graph") => Ok(git::graph(&app.root(), req.q("limit").parse().unwrap_or(400), req.q("all") != "0")),
        ("GET", "/api/git/commit") => git_commit_show(app, req.q("hash")),
        ("GET", "/api/git/commits") => checked_ref(req.q("range")).map(|r| git::commits(&app.root(), r)),
        ("GET", "/api/git/changes") => checked_ref(req.q("base")).map(|r| git::changed_vs(&app.root(), r)),
        ("GET", "/api/git/namestatus") => checked_ref(req.q("range")).map(|r| git::name_status(&app.root(), r)),
        ("GET", "/api/git/compare") => git_compare(app, req),
        ("GET", "/api/git/defaultbase") => Ok(jobj! {"base" => git::default_base(&app.root(), app.settings().get("baseBranch").str())}),
        ("POST", "/api/git/stage") => git_paths(app, &b, &["add", "-A", "--"]),
        ("POST", "/api/git/unstage") => git_unstage(app, &b),
        ("POST", "/api/git/discard") => git_discard(app, &b),
        ("POST", "/api/git/commit") => git_commit(app, &b),
        ("POST", "/api/git/checkout") => git_checkout(app, &b),
        ("POST", "/api/git/branch-create") => git_branch_create(app, &b),
        ("POST", "/api/git/branch-delete") => git_branch_delete(app, &b),
        ("POST", "/api/git/merge") => git_merge(app, &b),
        ("POST", "/api/git/rebase") => git_rebase(app, &b),
        ("POST", "/api/git/op") => git_op(app, &b),
        ("POST", "/api/git/remote") => git_remote(app, &b),

        ("GET", "/api/terms") => Ok(Json::Arr(app.terms.all().iter().map(|t| t.info()).collect())),
        ("POST", "/api/term/new") => app.spawn_shell(dim(&b, "cols", 100), dim(&b, "rows", 30)).map(|t| t.info()),
        ("POST", "/api/term/agent") => app.spawn_agent_terminal(dim(&b, "cols", 100), dim(&b, "rows", 30)).map(|t| t.info()),
        ("POST", "/api/term/input") => term_input(app, &b),
        ("POST", "/api/term/resize") => {
            if let Some(t) = app.terms.get(b.get("id").str()) {
                t.resize(dim(&b, "cols", 80), dim(&b, "rows", 24));
            }
            Ok(jobj! {"ok" => true})
        }
        ("POST", "/api/term/kill") => {
            if let Some(t) = app.terms.get(b.get("id").str()) {
                t.kill();
            }
            Ok(jobj! {"ok" => true})
        }
        ("POST", "/api/term/close") => {
            app.terms.remove(b.get("id").str());
            app.emit(jobj! {"type" => "term-closed", "id" => b.get("id").str()});
            Ok(jobj! {"ok" => true})
        }
        ("GET", "/api/term/buffer") => match app.terms.get(req.q("id")) {
            Some(t) => {
                let (data, end) = t.snapshot();
                Ok(jobj! {"data" => util::b64(&data), "end" => end, "info" => t.info()})
            }
            None => Err("no such terminal".into()),
        },

        ("GET", "/api/sessions") => Ok(sessions_list(app)),
        ("GET", "/api/session") => session_get(app, req.q("id")),
        ("GET", "/api/session/file") => session_file(app, req.q("id"), req.q("name"), req.q("clean") == "1"),
        ("POST", "/api/session/new") => session_new(app, &b),
        ("POST", "/api/session/activate") => session_activate(app, &b),
        ("POST", "/api/session/update") => session_update(app, &b),
        ("POST", "/api/session/delete") => session_delete(app, &b),
        ("POST", "/api/comment/add") => comment_add(app, &b),
        ("POST", "/api/comment/update") => comment_update(app, &b),
        ("POST", "/api/comment/delete") => comment_delete(app, &b),
        ("POST", "/api/run/preview") => run_preview(app, &b),
        ("POST", "/api/run/start") => {
            let p = b.get("prompt").as_str();
            app.start_run(b.get("sessionId").str(), b.get("action").str(), b.get("details").str(), p, dim(&b, "cols", 120), dim(&b, "rows", 32))
        }
        ("POST", "/api/run/import") => app.import_response(b.get("sessionId").str(), b.get("round").i64(), true).map(|ok| jobj! {"imported" => ok}),
        ("POST", "/api/adapt/apply") => adapt_apply(app, &b),

        ("GET", "/api/settings") => Ok(settings_get(app)),
        ("POST", "/api/settings/save") => settings_save(app, &b),
        ("POST", "/api/hook/run") => hook_run(app, &b),
        ("POST", "/api/cleanup") => Ok(jobj! {"removed" => app.cleanup()}),
        _ => return Response::err(404, "no such endpoint").into(),
    };
    match res {
        Ok(j) => Response::json(&j).into(),
        Err(e) => Response::err(400, &e).into(),
    }
}

fn dim(b: &Json, k: &str, d: u16) -> u16 {
    let v = b.get(k).i64();
    if v <= 0 {
        d
    } else {
        v.clamp(2, 1000) as u16
    }
}

fn checked_ref(r: &str) -> Result<&str, String> {
    if git::valid_ref(r) {
        Ok(r)
    } else {
        Err(format!("invalid ref '{}'", r))
    }
}

fn paths_of(b: &Json, k: &str) -> Vec<String> {
    config::str_list(b.get(k))
}

// ---------------------------------------------------------------- state

fn state(app: &App) -> R {
    let root = app.root();
    let st = app.store.state();
    Ok(jobj! {
        "home" => app.home().to_string_lossy().into_owned(),
        "root" => root.to_string_lossy().into_owned(),
        "name" => root.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default(),
        "homeName" => app.home().file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default(),
        "platform" => std::env::consts::OS,
        "branch" => git::current_branch(&root),
        "isRepo" => git::git_dir(&root).is_some(),
        "worktrees" => git::worktrees(&root),
        "activeSession" => st.get("activeSession").str(),
        "dataDir" => app.data().to_string_lossy().into_owned(),
        "userSettingsPath" => app.user_settings_path().to_string_lossy().into_owned(),
        "projectSettingsPath" => app.project_settings_path().to_string_lossy().into_owned(),
        "version" => env!("CARGO_PKG_VERSION"),
    })
}

fn worktree_switch(app: &App, b: &Json) -> R {
    let path = PathBuf::from(b.get("path").str());
    let wts = git::worktrees(&app.root());
    let canon = path.canonicalize().map_err(|e| e.to_string())?;
    let known = wts.items().iter().any(|w| std::path::Path::new(w.get("path").str()) == canon) || canon == app.home();
    if !known {
        return Err("not a worktree of this repository".into());
    }
    *app.root.lock().unwrap() = canon.clone();
    app.emit(jobj! {"type" => "root", "root" => canon.to_string_lossy().into_owned()});
    state(app)
}

fn worktree_add(app: &App, b: &Json) -> R {
    let root = app.root();
    let path = b.get("path").str().trim();
    let branch = b.get("branch").str().trim();
    if path.is_empty() {
        return Err("path required".into());
    }
    let target = if PathBuf::from(path).is_absolute() { PathBuf::from(path) } else { root.parent().unwrap_or(&root).join(path) };
    let t = target.to_string_lossy().into_owned();
    let mut args: Vec<&str> = vec!["worktree", "add"];
    let base = b.get("base").str();
    if b.get("newBranch").bool() {
        checked_ref(branch)?;
        args.extend(["-b", branch, &t]);
        if !base.is_empty() {
            args.push(checked_ref(base)?);
        }
    } else {
        args.push(&t);
        if !branch.is_empty() {
            args.push(checked_ref(branch)?);
        }
    }
    let o = git::run(&root, &args);
    if o.code != 0 {
        return Err(o.stderr);
    }
    Ok(jobj! {"path" => target.canonicalize().unwrap_or(target).to_string_lossy().into_owned(), "output" => o.stdout + &o.stderr})
}

fn worktree_remove(app: &App, b: &Json) -> R {
    let p = b.get("path").str();
    let canon = PathBuf::from(p).canonicalize().map_err(|e| e.to_string())?;
    if canon == app.root() {
        return Err("switch to another worktree before removing this one".into());
    }
    let mut args = vec!["worktree", "remove"];
    if b.get("force").bool() {
        args.push("--force");
    }
    args.push(p);
    git::ok(&app.root(), &args).map(|o| jobj! {"output" => o})
}

// ---------------------------------------------------------------- project folder picker

fn is_repo(p: &std::path::Path) -> bool {
    p.join(".git").exists()
}

/// List sub-directories of any folder (for the "Open folder" dialog).
fn browse(path: &str, hidden: bool) -> R {
    let dir = if path.trim().is_empty() { util::home_dir() } else { PathBuf::from(path.trim()) };
    let dir = dir.canonicalize().map_err(|e| format!("{}: {}", dir.display(), e))?;
    #[cfg(windows)]
    let dir = PathBuf::from(dir.to_string_lossy().trim_start_matches(r"\\?\").to_string());
    if !dir.is_dir() {
        return Err(format!("not a directory: {}", dir.display()));
    }
    let mut entries: Vec<(String, bool)> = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if !hidden && name.starts_with('.') {
                continue;
            }
            let p = e.path();
            if p.is_dir() {
                entries.push((name, is_repo(&p)));
            }
        }
    }
    entries.sort_by_key(|a| a.0.to_lowercase());
    let list: Vec<Json> = entries
        .into_iter()
        .map(|(n, r)| jobj! {"name" => &n, "path" => dir.join(&n).to_string_lossy().into_owned(), "repo" => r})
        .collect();
    let mut roots: Vec<Json> = Vec::new();
    if cfg!(windows) {
        for c in b'A'..=b'Z' {
            let d = format!("{}:\\", c as char);
            if std::path::Path::new(&d).exists() {
                roots.push(d.into());
            }
        }
    } else {
        roots.push("/".into());
    }
    Ok(jobj! {
        "path" => dir.to_string_lossy().into_owned(),
        "parent" => dir.parent().map(|p| p.to_string_lossy().into_owned()),
        "home" => util::home_dir().to_string_lossy().into_owned(),
        "repo" => is_repo(&dir), "entries" => list, "roots" => roots,
    })
}

fn recent(app: &App) -> Json {
    let cur = app.home().to_string_lossy().into_owned();
    Json::Arr(
        app.recent()
            .into_iter()
            .map(|p| {
                let pb = PathBuf::from(&p);
                jobj! {
                    "path" => &p, "name" => pb.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| p.clone()),
                    "exists" => pb.is_dir(), "current" => p == cur,
                }
            })
            .collect(),
    )
}

// ---------------------------------------------------------------- files

fn fs_list(app: &App, rel: &str) -> R {
    let dir = app.resolve(rel)?;
    let rd = std::fs::read_dir(&dir).map_err(|e| e.to_string())?;
    let mut entries: Vec<(bool, String)> = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if name == ".git" {
            continue;
        }
        let is_dir = e.file_type().map(|t| t.is_dir() || (t.is_symlink() && e.path().is_dir())).unwrap_or(false);
        entries.push((is_dir, name));
    }
    entries.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.to_lowercase().cmp(&b.1.to_lowercase())));
    let prefix = if rel.trim_matches('/').is_empty() { String::new() } else { format!("{}/", rel.trim_matches('/')) };
    // mark git-ignored entries (one git call per listing)
    let mut ignored = std::collections::HashSet::new();
    if !entries.is_empty() {
        use std::io::Write;
        let mut c = git::cmd(&app.root());
        c.args(["check-ignore", "-z", "--stdin"]).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null());
        if let Ok(mut child) = c.spawn() {
            if let Some(mut si) = child.stdin.take() {
                for (_, n) in &entries {
                    let _ = si.write_all(format!("{}{}\0", prefix, n).as_bytes());
                }
            }
            if let Ok(o) = child.wait_with_output() {
                for p in String::from_utf8_lossy(&o.stdout).split('\0').filter(|s| !s.is_empty()) {
                    ignored.insert(p.to_string());
                }
            }
        }
    }
    let list: Vec<Json> = entries
        .into_iter()
        .map(|(d, n)| {
            let path = format!("{}{}", prefix, n);
            jobj! {"name" => &n, "dir" => d, "ignored" => ignored.contains(&path), "path" => path}
        })
        .collect();
    Ok(Json::Arr(list))
}

fn mtime(p: &std::path::Path) -> u64 {
    std::fs::metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn fs_read(app: &App, rel: &str) -> R {
    let p = app.resolve(rel)?;
    let meta = std::fs::metadata(&p).map_err(|e| e.to_string())?;
    if meta.is_dir() {
        return Err("is a directory".into());
    }
    if meta.len() > 20 * 1024 * 1024 {
        return Ok(jobj! {"path" => rel, "tooLarge" => true, "size" => meta.len()});
    }
    let bytes = std::fs::read(&p).map_err(|e| e.to_string())?;
    let binary = bytes.iter().take(8000).any(|&c| c == 0);
    if binary {
        return Ok(jobj! {"path" => rel, "binary" => true, "size" => meta.len(), "mtime" => mtime(&p)});
    }
    let content = String::from_utf8_lossy(&bytes).into_owned();
    Ok(jobj! {"path" => rel, "content" => content, "size" => meta.len(), "mtime" => mtime(&p)})
}

fn fs_stat(app: &App, rel: &str) -> R {
    let p = app.resolve(rel)?;
    Ok(jobj! {"exists" => p.exists(), "mtime" => mtime(&p)})
}

fn fs_write(app: &App, b: &Json) -> R {
    let p = app.resolve(b.get("path").str())?;
    if let Some(d) = p.parent() {
        std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    std::fs::write(&p, b.get("content").str()).map_err(|e| e.to_string())?;
    app.emit(jobj! {"type" => "fs", "path" => b.get("path").str()});
    Ok(jobj! {"ok" => true, "mtime" => mtime(&p)})
}

fn fs_create(app: &App, b: &Json) -> R {
    let p = app.resolve(b.get("path").str())?;
    if p.exists() {
        return Err("already exists".into());
    }
    if b.get("dir").bool() {
        std::fs::create_dir_all(&p).map_err(|e| e.to_string())?;
    } else {
        if let Some(d) = p.parent() {
            std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
        }
        std::fs::write(&p, "").map_err(|e| e.to_string())?;
    }
    app.emit(jobj! {"type" => "fs"});
    Ok(jobj! {"ok" => true})
}

fn fs_delete(app: &App, b: &Json) -> R {
    let rel = b.get("path").str();
    if rel.trim_matches(['/', '.']).is_empty() {
        return Err("refusing to delete the project root".into());
    }
    let p = app.resolve(rel)?;
    if p.is_dir() {
        std::fs::remove_dir_all(&p).map_err(|e| e.to_string())?;
    } else {
        std::fs::remove_file(&p).map_err(|e| e.to_string())?;
    }
    app.emit(jobj! {"type" => "fs"});
    Ok(jobj! {"ok" => true})
}

fn fs_rename(app: &App, b: &Json) -> R {
    let from = app.resolve(b.get("from").str())?;
    let to = app.resolve(b.get("to").str())?;
    if to.exists() {
        return Err("target exists".into());
    }
    if let Some(d) = to.parent() {
        std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    std::fs::rename(&from, &to).map_err(|e| e.to_string())?;
    app.emit(jobj! {"type" => "fs"});
    Ok(jobj! {"ok" => true})
}

fn fs_files(app: &App) -> R {
    let root = app.root();
    let o = git::run(&root, &["ls-files", "-co", "--exclude-standard", "-z"]);
    let mut files: Vec<Json> = Vec::new();
    if o.code == 0 {
        files = o.stdout.split('\0').filter(|s| !s.is_empty()).take(100_000).map(Json::from).collect();
    } else {
        let mut stack = vec![root.clone()];
        while let Some(d) = stack.pop() {
            let Ok(rd) = std::fs::read_dir(&d) else { continue };
            for e in rd.flatten() {
                let n = e.file_name().to_string_lossy().into_owned();
                if matches!(n.as_str(), ".git" | "node_modules" | "target" | ".agentdesk") {
                    continue;
                }
                let p = e.path();
                if p.is_dir() {
                    stack.push(p);
                } else if files.len() < 100_000 {
                    files.push(app.rel(&p).into());
                }
            }
        }
    }
    Ok(Json::Arr(files))
}

fn fs_search(app: &App, q: &str, case: bool) -> R {
    if q.is_empty() {
        return Ok(Json::arr());
    }
    let mut args = vec!["grep", "-n", "-I", "--no-color", "-F", "--untracked", "-e", q];
    if !case {
        args.insert(1, "-i");
    }
    let o = git::run(&app.root(), &args);
    let mut out = Vec::new();
    for l in o.stdout.lines().take(2000) {
        let mut it = l.splitn(3, ':');
        let (Some(f), Some(n), Some(t)) = (it.next(), it.next(), it.next()) else { continue };
        out.push(jobj! {"path" => f, "line" => n.parse::<i64>().unwrap_or(0), "text" => util::head(t, 300)});
    }
    Ok(Json::Arr(out))
}

// ---------------------------------------------------------------- git

fn git_diff(app: &App, req: &Request) -> R {
    let path = req.q("path");
    if !path.is_empty() {
        app.resolve(path)?;
    }
    let base = req.q("base");
    if !base.is_empty() {
        checked_ref(base)?;
    }
    let ctx = req.q("context").parse().unwrap_or(3);
    git::diff(&app.root(), req.q("mode"), path, base, req.q("untracked") == "1", ctx).map(|d| jobj! {"diff" => d})
}

fn git_show(app: &App, r: &str, path: &str) -> R {
    checked_ref(r)?;
    app.resolve(path)?;
    let o = git::run(&app.root(), &["show", &format!("{}:{}", r, path)]);
    if o.code != 0 {
        return Ok(jobj! {"content" => "", "missing" => true});
    }
    Ok(jobj! {"content" => o.stdout})
}

fn git_commit_show(app: &App, hash: &str) -> R {
    checked_ref(hash)?;
    let root = app.root();
    let meta = git::ok(&root, &["show", "-s", "--format=%H%n%an <%ae>%n%ad%n%D%n%P%n%B", hash])?;
    let diff = git::ok(&root, &["show", "--format=", "-M", "--no-color", "--no-ext-diff", hash])?;
    let mut lines = meta.lines();
    Ok(jobj! {
        "hash" => lines.next().unwrap_or(""), "author" => lines.next().unwrap_or(""),
        "date" => lines.next().unwrap_or(""), "refs" => lines.next().unwrap_or(""),
        "parents" => lines.next().unwrap_or(""), "message" => lines.collect::<Vec<_>>().join("\n"),
        "diff" => diff,
    })
}

fn after_git(app: &App, o: git::Out) -> R {
    app.emit(jobj! {"type" => "git"});
    if o.code != 0 {
        let msg = format!("{}{}", o.stderr.trim(), if o.stdout.trim().is_empty() { String::new() } else { format!("\n{}", o.stdout.trim()) });
        return Err(if msg.trim().is_empty() { format!("git exited with {}", o.code) } else { msg });
    }
    Ok(git::out_json(&o))
}

fn git_paths(app: &App, b: &Json, prefix: &[&str]) -> R {
    let paths = paths_of(b, "paths");
    let mut args: Vec<&str> = prefix.to_vec();
    if paths.is_empty() {
        args.push(".");
    } else {
        args.extend(paths.iter().map(|s| s.as_str()));
    }
    after_git(app, git::run(&app.root(), &args))
}

fn git_unstage(app: &App, b: &Json) -> R {
    let root = app.root();
    let has_head = git::run(&root, &["rev-parse", "--verify", "-q", "HEAD"]).code == 0;
    if has_head {
        git_paths(app, b, &["reset", "-q", "HEAD", "--"])
    } else {
        git_paths(app, b, &["rm", "--cached", "-r", "-q", "--"])
    }
}

fn git_discard(app: &App, b: &Json) -> R {
    let tracked = paths_of(b, "paths");
    for u in paths_of(b, "untracked") {
        let p = app.resolve(&u)?;
        if p.is_dir() {
            let _ = std::fs::remove_dir_all(&p);
        } else {
            let _ = std::fs::remove_file(&p);
        }
    }
    if tracked.is_empty() {
        app.emit(jobj! {"type" => "git"});
        return Ok(jobj! {"ok" => true});
    }
    let mut args = vec!["checkout", "--"];
    args.extend(tracked.iter().map(|s| s.as_str()));
    after_git(app, git::run(&app.root(), &args))
}

fn git_commit(app: &App, b: &Json) -> R {
    let msg = b.get("message").str();
    let amend = b.get("amend").bool();
    if msg.trim().is_empty() && !amend {
        return Err("commit message required".into());
    }
    let mut args = vec!["commit"];
    if b.get("all").bool() {
        args.push("-a");
    }
    if amend {
        args.push("--amend");
    }
    if b.get("noVerify").bool() {
        args.push("--no-verify");
    }
    if msg.trim().is_empty() {
        args.push("--no-edit");
    } else {
        args.extend(["-m", msg]);
    }
    after_git(app, git::run(&app.root(), &args))
}

fn git_checkout(app: &App, b: &Json) -> R {
    let r = checked_ref(b.get("ref").str())?;
    after_git(app, git::run(&app.root(), &["checkout", r]))
}

fn git_branch_create(app: &App, b: &Json) -> R {
    let name = checked_ref(b.get("name").str())?;
    let start = b.get("start").str();
    let mut args = vec!["checkout", "-b", name];
    if !start.is_empty() {
        args.push(checked_ref(start)?);
    }
    if !b.get("checkout").bool_or(true) {
        args = vec!["branch", name];
        if !start.is_empty() {
            args.push(start);
        }
    }
    after_git(app, git::run(&app.root(), &args))
}

fn git_branch_delete(app: &App, b: &Json) -> R {
    let name = checked_ref(b.get("name").str())?;
    if b.get("remote").bool() {
        let (remote, br) = name.split_once('/').ok_or("expected remote/branch")?;
        return after_git(app, git::run(&app.root(), &["push", remote, "--delete", br]));
    }
    after_git(app, git::run(&app.root(), &["branch", if b.get("force").bool() { "-D" } else { "-d" }, name]))
}

fn git_merge(app: &App, b: &Json) -> R {
    let r = checked_ref(b.get("ref").str())?;
    let mut args = vec!["merge"];
    match b.get("mode").str() {
        "no-ff" => args.push("--no-ff"),
        "ff-only" => args.push("--ff-only"),
        "squash" => args.push("--squash"),
        _ => {}
    }
    let msg = b.get("message").str();
    if !msg.is_empty() && b.get("mode").str() != "squash" {
        args.extend(["-m", msg]);
    }
    args.push(r);
    let root = app.root();
    let o = git::run(&root, &args);
    let squash = b.get("mode").str() == "squash";
    let mut res = after_git(app, o)?;
    if squash {
        let msg = git::git_dir(&root).and_then(|d| std::fs::read_to_string(d.join("SQUASH_MSG")).ok()).unwrap_or_default();
        res.set("squashMessage", msg);
    }
    Ok(res)
}

fn git_rebase(app: &App, b: &Json) -> R {
    let onto = checked_ref(b.get("onto").str())?;
    let root = app.root();
    let todo = b.get("todo").items();
    if todo.is_empty() {
        let mut args = vec!["rebase"];
        if b.get("autostash").bool() {
            args.push("--autostash");
        }
        args.push(onto);
        return after_git(app, git::run(&root, &args));
    }
    let dir = app.data().join("tmp").join(format!("rebase-{}", util::short_id()));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut text = String::new();
    for (i, t) in todo.iter().enumerate() {
        let hash = t.get("hash").str();
        if hash.is_empty() || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(format!("invalid commit hash '{}'", hash));
        }
        let action = t.get("action").str();
        if i == 0 && matches!(action, "squash" | "fixup") {
            return Err("the first commit cannot be squashed/fixed up".into());
        }
        match action {
            "pick" | "squash" | "fixup" | "drop" => text.push_str(&format!("{} {}\n", action, hash)),
            "reword" => {
                let mf = dir.join(format!("msg-{}.txt", i));
                std::fs::write(&mf, t.get("message").str()).map_err(|e| e.to_string())?;
                text.push_str(&format!("pick {}\nexec git commit --amend --no-verify -F {}\n", hash, sh_path(&mf)));
            }
            _ => return Err(format!("unknown rebase action '{}'", action)),
        }
    }
    let todo_file = dir.join("todo.txt");
    std::fs::write(&todo_file, &text).map_err(|e| e.to_string())?;
    let editor = format!("{} --write-todo {}", sh_path(&app.exe), sh_path(&todo_file));
    let mut args = vec!["rebase", "-i"];
    if b.get("autostash").bool() {
        args.push("--autostash");
    }
    args.push(onto);
    let o = git::run_env(&root, &args, &[("GIT_SEQUENCE_EDITOR", editor)]);
    after_git(app, o)
}

fn git_op(app: &App, b: &Json) -> R {
    let kind = match b.get("kind").str() {
        "rebasing" | "rebase" => "rebase",
        "merging" | "merge" => "merge",
        "cherry-picking" | "cherry-pick" => "cherry-pick",
        "reverting" | "revert" => "revert",
        k => return Err(format!("unknown operation {}", k)),
    };
    let op = match b.get("op").str() {
        "continue" => "--continue",
        "abort" => "--abort",
        "skip" => "--skip",
        o => return Err(format!("unknown op {}", o)),
    };
    after_git(app, git::run(&app.root(), &[kind, op]))
}

fn git_remote(app: &Arc<App>, b: &Json) -> R {
    let root = app.root();
    let has_up = git::run(&root, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).code == 0;
    let remote = if b.get("remote").str().is_empty() { "origin".to_string() } else { checked_ref(b.get("remote").str())?.to_string() };
    let mut argv: Vec<String> = vec!["git".into()];
    let push = |argv: &mut Vec<String>, extra: &[&str]| {
        argv.push("push".into());
        argv.extend(extra.iter().map(|s| s.to_string()));
        if !has_up {
            argv.extend(["-u".into(), remote.clone(), "HEAD".into()]);
        }
    };
    match b.get("op").str() {
        "fetch" => argv.extend(["fetch".into(), "--all".into(), "--prune".into()]),
        "pull" => argv.push("pull".into()),
        "pull-rebase" => argv.extend(["pull".into(), "--rebase".into()]),
        "push" => push(&mut argv, &[]),
        "force-with-lease" => push(&mut argv, &["--force-with-lease"]),
        "force" => push(&mut argv, &["--force"]),
        o => return Err(format!("unknown remote op {}", o)),
    }
    let title = format!("git {}", b.get("op").str());
    let t = app.spawn_plain(&title, "git", argv, dim(b, "cols", 120), dim(b, "rows", 24), None)?;
    Ok(t.info())
}

fn term_input(app: &App, b: &Json) -> R {
    let t = app.terms.get(b.get("id").str()).ok_or("no such terminal")?;
    t.write(b.get("data").str().as_bytes()).map_err(|e| e.to_string())?;
    Ok(jobj! {"ok" => true})
}

// ---------------------------------------------------------------- sessions

fn sessions_list(app: &App) -> Json {
    let list: Vec<Json> = app
        .store
        .list()
        .into_iter()
        .map(|s| {
            let comments = s.get("comments").items();
            let open = comments.iter().filter(|c| matches!(c.get("status").str(), "open" | "pending")).count();
            jobj! {
                "id" => s.get("id").str(), "kind" => s.get("kind").str(), "title" => s.get("title").str(),
                "status" => s.get("status").str(), "created" => s.get("created").str(), "updated" => s.get("updated").str(),
                "branch" => s.get("branch").str(), "rounds" => s.get("rounds").items().len(),
                "comments" => comments.len(), "open" => open,
            }
        })
        .collect();
    Json::Arr(list)
}

fn session_get(app: &App, id: &str) -> R {
    let mut s = app.store.load(id)?;
    // annotate rounds with whether their terminal is still alive in this process
    if let Some(rs) = s.get_mut("rounds").and_then(|r| r.items_mut()) {
        for r in rs.iter_mut() {
            let alive = app.terms.get(r.get("termId").str()).map(|t| t.exit_code().is_none()).unwrap_or(false);
            r.set("termAlive", alive);
        }
    }
    s.set("events", Json::Arr(app.store.events(id)));
    Ok(s)
}

fn session_file(app: &App, id: &str, name: &str, clean: bool) -> R {
    let text = app.store.read_file(id, name).ok_or("file not found")?;
    let text = if clean { util::clean_terminal_text(&text) } else { text };
    Ok(jobj! {"name" => name, "content" => text})
}

fn session_new(app: &App, b: &Json) -> R {
    let kind = b.get("kind").str();
    if !matches!(kind, "review" | "implement" | "adapt") {
        return Err("kind must be review, implement or adapt".into());
    }
    let root = app.root();
    let base = b.get("base").str();
    if !base.is_empty() {
        checked_ref(base)?;
    }
    let title = if b.get("title").str().trim().is_empty() {
        match kind {
            "adapt" => format!("Adapt steering {}", &util::iso(util::now_ms())[..10]),
            "implement" => {
                let d = b.get("details").str().lines().next().unwrap_or("Implementation").to_string();
                util::head(&d, 80).replace("\n[…truncated…]", "…")
            }
            _ => format!("Review {}", git::current_branch(&root)),
        }
    } else {
        b.get("title").str().trim().to_string()
    };
    let compare = parse_compare(b.get("compare"))?;
    let base = if compare.is_null() { base.to_string() } else { compare.get("from").str().to_string() };
    let extra = jobj! {
        "base" => base, "details" => b.get("details").str(), "compare" => compare,
        "branch" => git::current_branch(&root), "worktree" => root.to_string_lossy().into_owned(),
        "head" => git::run(&root, &["rev-parse", "HEAD"]).stdout.trim(),
    };
    let s = app.store.create(kind, &title, extra)?;
    if kind != "adapt" || b.get("activate").bool() {
        app.store.set_state("activeSession", s.get("id").clone());
    }
    app.emit(jobj! {"type" => "session", "id" => s.get("id").str()});
    Ok(s)
}

fn session_activate(app: &App, b: &Json) -> R {
    let id = b.get("id").str();
    if !id.is_empty() {
        app.store.load(id)?;
    }
    app.store.set_state("activeSession", id.into());
    app.emit(jobj! {"type" => "session", "id" => id});
    Ok(jobj! {"ok" => true})
}

/// {from, to, dots} from the client; Null when absent. Empty `to` = working tree.
fn parse_compare(c: &Json) -> R {
    if !c.is_obj() || c.get("from").str().trim().is_empty() {
        return Ok(Json::Null);
    }
    let from = checked_ref(c.get("from").str().trim())?.to_string();
    let to = c.get("to").str().trim().to_string();
    if !to.is_empty() {
        checked_ref(&to)?;
    }
    Ok(jobj! {"from" => from, "to" => to, "dots" => if c.get("dots").i64() == 2 { 2 } else { 3 }})
}

fn git_compare(app: &App, req: &Request) -> R {
    let root = app.root();
    let from = if req.q("from").is_empty() { git::default_base(&root, app.settings().get("baseBranch").str()) } else { checked_ref(req.q("from"))?.to_string() };
    let to = req.q("to");
    if !to.is_empty() {
        checked_ref(to)?;
    }
    if git::run(&root, &["rev-parse", "--verify", "-q", &from]).code != 0 {
        return Err(format!("unknown ref '{}'", from));
    }
    if !to.is_empty() && git::run(&root, &["rev-parse", "--verify", "-q", to]).code != 0 {
        return Err(format!("unknown ref '{}'", to));
    }
    Ok(git::compare(&root, &from, to, if req.q("dots") == "2" { 2 } else { 3 }))
}

fn session_update(app: &App, b: &Json) -> R {
    let id = b.get("id").str();
    let mut changes = Json::obj();
    app.modify_session(id, |s| {
        for k in ["title", "base", "status", "details"] {
            if let Some(v) = b.get(k).as_str() {
                if k == "base" && !v.is_empty() {
                    checked_ref(v)?;
                }
                s.set(k, v);
                changes.set(k, v);
            }
        }
        if b.get("compare").is_obj() || b.get("resetCompare").bool() {
            let c = if b.get("resetCompare").bool() { Json::Null } else { parse_compare(b.get("compare"))? };
            if !c.is_null() {
                s.set("base", c.get("from").str());
            }
            s.set("compare", c.clone());
            changes.set("compare", c);
        }
        Ok(())
    })?;
    app.store.event(id, jobj! {"type" => "session-updated", "changes" => changes});
    Ok(jobj! {"ok" => true})
}

fn session_delete(app: &App, b: &Json) -> R {
    let id = b.get("id").str();
    let dir = app.store.session_dir(id)?;
    std::fs::remove_dir_all(dir).map_err(|e| e.to_string())?;
    if app.store.state().get("activeSession").str() == id {
        app.store.set_state("activeSession", "".into());
    }
    app.emit(jobj! {"type" => "session", "id" => id});
    Ok(jobj! {"ok" => true})
}

fn comment_add(app: &App, b: &Json) -> R {
    let sid = b.get("sessionId").str();
    let file = b.get("file").str();
    if !file.is_empty() {
        app.resolve(file)?;
    }
    if b.get("text").str().trim().is_empty() {
        return Err("comment text required".into());
    }
    // comments made in a compare view are on another ref's version of the file
    let side_old = b.get("side").str() == "old";
    let r = b.get("ref").str().trim();
    if !r.is_empty() {
        checked_ref(r)?;
    }
    let mut snippet = util::head(b.get("snippet").str(), 4000);
    let line = b.get("line").i64();
    let snap_ref = if side_old { b.get("oldRef").str().trim() } else { r };
    if !snap_ref.is_empty() && !file.is_empty() && line > 0 && git::valid_ref(snap_ref) {
        let o = git::run(&app.root(), &["show", &format!("{}:{}", snap_ref, b.get("oldFile").as_str().filter(|s| side_old && !s.is_empty()).unwrap_or(file))]);
        if o.code == 0 {
            snippet = prompt::snippet_from_text(&o.stdout, line, b.get("endLine").i64());
        }
    }
    let c = jobj! {
        "id" => util::short_id(), "author" => "user", "file" => file,
        "line" => line, "endLine" => b.get("endLine").i64(), "side" => if side_old { "old" } else { "new" },
        "ref" => r, "text" => b.get("text").str(), "snippet" => snippet,
        "status" => "open", "created" => util::iso(util::now_ms()),
    };
    let cc = c.clone();
    app.modify_session(sid, |s| {
        let round = s.get("rounds").items().len() as i64 + 1;
        let mut c = cc;
        c.set("round", round);
        s.entry("comments", Json::arr()).push(c);
        Ok(())
    })?;
    app.store.event(sid, jobj! {"type" => "comment-added", "comment" => c.clone()});
    Ok(c)
}

fn comment_update(app: &App, b: &Json) -> R {
    let sid = b.get("sessionId").str();
    let cid = b.get("id").str().to_string();
    let mut ev = jobj! {"type" => "comment-updated", "id" => &cid};
    app.modify_session(sid, |s| {
        let cs = s.get_mut("comments").and_then(|c| c.items_mut()).ok_or("no comments")?;
        let c = cs.iter_mut().find(|c| c.get("id").str() == cid).ok_or("comment not found")?;
        let now = util::iso(util::now_ms());
        if let Some(st) = b.get("status").as_str() {
            if !matches!(st, "open" | "pending" | "accepted" | "rejected" | "resolved") {
                return Err("invalid status".into());
            }
            let old = c.get("status").str().to_string();
            c.entry("history", Json::arr()).push(jobj! {"at" => &now, "status" => st, "from" => old.as_str()});
            c.set("status", st);
            ev.set("status", st);
            ev.set("from", old);
        }
        if let Some(t) = b.get("text").as_str() {
            let old = c.get("text").str().to_string();
            c.entry("history", Json::arr()).push(jobj! {"at" => &now, "text" => old.as_str()});
            c.set("text", t);
            ev.set("text", t);
            ev.set("previousText", old);
        }
        if let Some(r) = b.get("reply").as_str() {
            c.entry("replies", Json::arr()).push(jobj! {"author" => "user", "text" => r, "at" => &now});
            ev.set("reply", r);
        }
        c.set("updated", now);
        Ok(())
    })?;
    app.store.event(sid, ev);
    Ok(jobj! {"ok" => true})
}

fn comment_delete(app: &App, b: &Json) -> R {
    let sid = b.get("sessionId").str();
    let cid = b.get("id").str().to_string();
    let mut removed = Json::Null;
    app.modify_session(sid, |s| {
        if let Some(cs) = s.get_mut("comments").and_then(|c| c.items_mut()) {
            if let Some(i) = cs.iter().position(|c| c.get("id").str() == cid) {
                removed = cs.remove(i);
            }
        }
        Ok(())
    })?;
    app.store.event(sid, jobj! {"type" => "comment-deleted", "comment" => removed});
    Ok(jobj! {"ok" => true})
}

fn run_preview(app: &App, b: &Json) -> R {
    let s = app.store.load(b.get("sessionId").str())?;
    let p = app.prepare_run(&s, b.get("action").str(), b.get("details").str(), None)?;
    Ok(jobj! {
        "round" => p.n, "prompt" => p.prompt, "commandTemplate" => p.command_template,
        "argv0" => p.argv.first().cloned().unwrap_or_default(), "comments" => p.comment_ids.len(),
        "base" => p.base, "compare" => p.compare, "warnings" => p.warnings.iter().map(Json::from).collect::<Vec<_>>(),
    })
}

fn adapt_apply(app: &App, b: &Json) -> R {
    let scope = b.get("scope").str();
    let path = if scope == "project" { app.project_settings_path() } else { app.user_settings_path() };
    let mut settings = config::load(&path);
    let mut applied = 0;
    {
        let list = settings.entry("steering", Json::arr());
        if !list.is_arr() {
            *list = Json::arr();
        }
        let v = list.items_mut().unwrap();
        for sg in b.get("suggestions").items() {
            let text = sg.get("text").str().trim();
            if text.is_empty() {
                continue;
            }
            let replaces = sg.get("replaces").str();
            let ctx: Vec<Json> = config::str_list(sg.get("contexts")).into_iter().filter(|c| matches!(c.as_str(), "review" | "fix" | "implement" | "adapt")).map(Json::from).collect();
            if let Some(existing) = v.iter_mut().find(|e| !replaces.is_empty() && e.get("id").str() == replaces) {
                existing.set("text", text);
                if !ctx.is_empty() {
                    existing.set("contexts", ctx);
                }
            } else {
                v.push(jobj! {"id" => util::short_id(), "text" => text, "contexts" => ctx, "enabled" => true, "source" => "adapt"});
            }
            applied += 1;
        }
    }
    config::save(&path, &settings)?;
    let sid = b.get("sessionId").str();
    if !sid.is_empty() {
        let ids: Vec<String> = b.get("suggestions").items().iter().map(|s| s.get("id").str().to_string()).collect();
        let _ = app.modify_session(sid, |s| {
            if let Some(v) = s.get_mut("suggestions").and_then(|x| x.items_mut()) {
                for x in v.iter_mut() {
                    if ids.iter().any(|i| i == x.get("id").str()) {
                        x.set("status", "applied");
                        x.set("appliedScope", scope);
                    }
                }
            }
            Ok(())
        });
        app.store.event(sid, jobj! {"type" => "suggestions-applied", "scope" => scope, "suggestions" => b.get("suggestions").clone()});
    }
    app.emit(jobj! {"type" => "settings"});
    Ok(jobj! {"applied" => applied})
}

// ---------------------------------------------------------------- settings & hooks

fn settings_get(app: &App) -> Json {
    let user = config::normalize(&config::load(&app.user_settings_path()));
    let project = config::normalize(&config::load(&app.project_settings_path()));
    jobj! {
        "user" => user.clone(), "project" => project.clone(), "merged" => config::merge(&user, &project),
        "defaults" => config::defaults(),
        "userPath" => app.user_settings_path().to_string_lossy().into_owned(),
        "projectPath" => app.project_settings_path().to_string_lossy().into_owned(),
    }
}

fn ensure_ids(v: &mut Json, key: &str) {
    if let Some(list) = v.get_mut(key).and_then(|x| x.items_mut()) {
        for it in list.iter_mut() {
            if it.is_obj() && it.get("id").str().is_empty() {
                it.set("id", util::short_id());
            }
            it.remove("scope");
        }
    }
}

fn settings_save(app: &App, b: &Json) -> R {
    let mut s = b.get("settings").clone();
    if !s.is_obj() {
        return Err("settings must be an object".into());
    }
    ensure_ids(&mut s, "steering");
    ensure_ids(&mut s, "hooks");
    s = config::normalize(&s);
    if let Some(list) = s.get_mut("prompts").and_then(|x| x.items_mut()) {
        list.retain(|it| !config::sanitize_name(it.get("name").str()).is_empty());
        for it in list.iter_mut() {
            it.remove("scope");
            let name = config::sanitize_name(it.get("name").str());
            it.set("name", name);
        }
        let mut seen = std::collections::HashSet::new();
        list.retain(|it| seen.insert(it.get("name").str().to_lowercase()));
    }
    let path = match b.get("scope").str() {
        "project" => app.project_settings_path(),
        "user" => app.user_settings_path(),
        _ => return Err("scope must be user or project".into()),
    };
    config::save(&path, &s)?;
    app.emit(jobj! {"type" => "settings"});
    Ok(settings_get(app))
}

fn hook_run(app: &Arc<App>, b: &Json) -> R {
    let settings = app.settings();
    let id = b.get("hookId").str();
    let hook = settings.get("hooks").items().iter().find(|h| h.get("id").str() == id).cloned().ok_or("hook not found")?;
    let sid = b.get("sessionId").str();
    let t = app.spawn_hook(&hook, b.get("event").str(), b.get("vars"), if sid.is_empty() { None } else { Some(sid) }, dim(b, "cols", 120), dim(b, "rows", 30))?;
    Ok(t.info())
}
