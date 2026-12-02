//! Application state and the orchestration of agent runs, hooks and terminals.

use crate::config;
use crate::git;
use crate::json::Json;
use crate::jobj;
use crate::prompt::{self, Vars};
use crate::store::Store;
use crate::term::{Hub, SpawnOpts, Term, Terms};
use crate::util::{self, QuoteStyle};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};

pub struct App {
    home: Mutex<PathBuf>,
    pub root: Mutex<PathBuf>,
    pub user_dir: PathBuf,
    pub token: String,
    pub port: Mutex<u16>,
    pub hub: Arc<Hub>,
    pub terms: Terms,
    pub store: Store,
    pub lock: Mutex<()>,
    pub exe: PathBuf,
    /// Extra accepted Host headers (e.g. "myhost:8080" when published through Docker).
    pub extra_hosts: Vec<String>,
}

pub struct Prepared {
    pub n: i64,
    pub prompt: String,
    pub command: String,
    pub command_template: String,
    pub argv: Vec<String>,
    pub prompt_file: PathBuf,
    pub response_file: PathBuf,
    pub comment_ids: Vec<String>,
    pub details: String,
    pub base: String,
    pub compare: Json,
    pub warnings: Vec<String>,
}

fn round_file(n: i64, what: &str) -> String {
    format!("round-{}.{}", n, what)
}

impl App {
    pub fn new(home: PathBuf, token: String) -> App {
        let data = home.join(config::DIR_NAME);
        let user_dir = util::home_dir().join(config::DIR_NAME);
        App {
            root: Mutex::new(home.clone()),
            store: Store::new(data),
            home: Mutex::new(home),
            user_dir,
            token,
            port: Mutex::new(0),
            hub: Arc::new(Hub::default()),
            terms: Terms::default(),
            lock: Mutex::new(()),
            exe: std::env::current_exe().unwrap_or_else(|_| PathBuf::from("agentdesk")),
            extra_hosts: Vec::new(),
        }
    }

    pub fn root(&self) -> PathBuf {
        self.root.lock().unwrap().clone()
    }
    /// The opened project folder (repository root); `.agentdesk/` lives here.
    pub fn home(&self) -> PathBuf {
        self.home.lock().unwrap().clone()
    }
    pub fn data(&self) -> PathBuf {
        self.home().join(config::DIR_NAME)
    }

    /// Switch the whole app to another project folder (in place, no restart).
    pub fn open_project(&self, dir: &Path) -> Result<PathBuf, String> {
        let dir = dir.canonicalize().map_err(|e| format!("{}: {}", dir.display(), e))?;
        if !dir.is_dir() {
            return Err(format!("not a directory: {}", dir.display()));
        }
        let home = crate::git::toplevel(&dir).unwrap_or(dir);
        #[cfg(windows)]
        let home = PathBuf::from(home.to_string_lossy().trim_start_matches(r"\\?\").to_string());
        {
            let _g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
            *self.home.lock().unwrap() = home.clone();
            *self.root.lock().unwrap() = home.clone();
            self.store.set_dir(home.join(config::DIR_NAME));
        }
        self.store.ensure();
        self.add_recent(&home);
        self.emit(jobj! {"type" => "project", "home" => home.to_string_lossy().into_owned()});
        Ok(home)
    }

    fn recent_path(&self) -> PathBuf {
        self.user_dir.join("recent.json")
    }
    pub fn recent(&self) -> Vec<String> {
        config::str_list(&config::load_any(&self.recent_path()))
    }
    pub fn add_recent(&self, p: &Path) {
        let s = p.to_string_lossy().into_owned();
        let mut list = self.recent();
        list.retain(|x| x != &s);
        list.insert(0, s);
        list.truncate(20);
        let _ = config::save(&self.recent_path(), &Json::Arr(list.into_iter().map(Json::from).collect()));
    }
    pub fn remove_recent(&self, p: &str) {
        let mut list = self.recent();
        list.retain(|x| x != p);
        let _ = config::save(&self.recent_path(), &Json::Arr(list.into_iter().map(Json::from).collect()));
    }
    pub fn user_settings_path(&self) -> PathBuf {
        self.user_dir.join("settings.json")
    }
    pub fn project_settings_path(&self) -> PathBuf {
        self.data().join("settings.json")
    }
    pub fn settings(&self) -> Json {
        config::merge(&config::load(&self.user_settings_path()), &config::load(&self.project_settings_path()))
    }
    pub fn emit(&self, ev: Json) {
        self.hub.send(&ev);
    }

    /// Load, mutate and save a session under the session lock; notifies the UI.
    pub fn modify_session<R>(&self, id: &str, f: impl FnOnce(&mut Json) -> Result<R, String>) -> Result<R, String> {
        let r = {
            let _g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
            let mut s = self.store.load(id)?;
            let r = f(&mut s)?;
            self.store.save(&mut s)?;
            r
        };
        self.emit(jobj! {"type" => "session", "id" => id});
        Ok(r)
    }

    /// Resolve a client-supplied relative path safely inside the active root.
    pub fn resolve(&self, rel: &str) -> Result<PathBuf, String> {
        let root = self.root();
        let rel = rel.trim_start_matches(['/', '\\']);
        for c in Path::new(rel).components() {
            match c {
                Component::Normal(_) | Component::CurDir => {}
                _ => return Err(format!("invalid path: {}", rel)),
            }
        }
        let p = if rel.is_empty() { root.clone() } else { root.join(rel) };
        let mut probe = p.clone();
        while !probe.exists() {
            if !probe.pop() {
                break;
            }
        }
        let canon_root = root.canonicalize().map_err(|e| e.to_string())?;
        let canon = probe.canonicalize().map_err(|e| e.to_string())?;
        if !canon.starts_with(&canon_root) {
            return Err("path escapes the project".into());
        }
        Ok(p)
    }

    pub fn rel(&self, p: &Path) -> String {
        p.strip_prefix(self.root()).unwrap_or(p).to_string_lossy().replace('\\', "/")
    }

    pub fn shell(&self, settings: &Json) -> Vec<String> {
        let sh = config::str_list(settings.get("shell"));
        if sh.is_empty() {
            config::str_list(config::defaults().get("shell"))
        } else {
            sh
        }
    }

    /// Expand a command template and wrap it into the configured shell.
    pub fn command_argv(&self, settings: &Json, template: &str, vars: &Vars) -> (Vec<String>, String) {
        let mut sh = self.shell(settings);
        let style = util::quote_style_for(&sh[0]);
        let cmd = prompt::expand_command(template, vars, settings, style);
        if style == QuoteStyle::PowerShell && sh.last().map(|s| s.eq_ignore_ascii_case("-command")).unwrap_or(false) {
            // -EncodedCommand avoids every PowerShell quoting pitfall
            sh.pop();
            sh.push("-EncodedCommand".into());
            let utf16: Vec<u8> = cmd.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
            sh.push(util::b64(&utf16));
        } else {
            sh.push(cmd.clone());
        }
        (sh, cmd)
    }

    pub fn base_vars(&self) -> Vars {
        let root = self.root();
        let mut v = Vars::new();
        v.insert("PROJECT_DIR".into(), root.to_string_lossy().into_owned());
        v.insert("BRANCH".into(), git::current_branch(&root));
        v.insert("DATA_DIR".into(), self.data().to_string_lossy().into_owned());
        v
    }

    fn env_from_vars(vars: &Vars) -> Vec<(String, String)> {
        let mut env = Vec::new();
        for k in ["PROMPT_FILE", "RESPONSE_FILE", "SESSION_ID", "SESSION_DIR", "PROJECT_DIR", "CONTEXT", "BRANCH", "BASE"] {
            if let Some(v) = vars.get(k) {
                env.push((format!("AD_{}", k), v.clone()));
            }
        }
        env
    }

    pub fn prepare_run(&self, session: &Json, action: &str, details: &str, prompt_override: Option<&str>) -> Result<Prepared, String> {
        if !matches!(action, "review" | "fix" | "implement" | "adapt") {
            return Err(format!("unknown action {}", action));
        }
        let settings = self.settings();
        let root = self.root();
        let sid = session.get("id").str();
        let sdir = self.store.session_dir(sid)?;
        let n = session.get("rounds").items().len() as i64 + 1;
        let response_file = sdir.join(round_file(n, "response.json"));
        let prompt_file = sdir.join(round_file(n, "prompt.md"));
        let default_base = git::default_base(&root, settings.get("baseBranch").str());
        let (cmp_from, cmp_to, cmp_dots) = prompt::compare_spec(session, &default_base);
        let base = cmp_from.clone();
        let compare = git::compare(&root, &cmp_from, &cmp_to, cmp_dots);
        let compare_text = prompt::compare_text(&compare, &git::current_branch(&root));
        let details = if details.trim().is_empty() { session.get("details").str().to_string() } else { details.to_string() };
        let comments = prompt::select_comments(session, action);
        let comment_ids: Vec<String> = comments.iter().map(|c| c.get("id").str().to_string()).collect();
        let max = settings.get("historyMaxChars").i64().max(2000) as usize;

        let mut vars = self.base_vars();
        vars.insert("SESSION_ID".into(), sid.to_string());
        vars.insert("SESSION_DIR".into(), sdir.to_string_lossy().into_owned());
        vars.insert("RESPONSE_FILE".into(), response_file.to_string_lossy().into_owned());
        vars.insert("PROMPT_FILE".into(), prompt_file.to_string_lossy().into_owned());
        vars.insert("BASE".into(), base.clone());
        vars.insert("COMPARE".into(), compare_text.clone());
        vars.insert("COMPARE_FROM".into(), cmp_from.clone());
        vars.insert("COMPARE_TO".into(), if cmp_to.is_empty() { "working tree".into() } else { cmp_to.clone() });
        vars.insert("CONTEXT".into(), action.to_string());
        vars.insert("DETAILS".into(), details.clone());
        let comments_text = prompt::format_comments(&root, &comments, action);
        let history_text = prompt::format_history(&self.store, session, max);
        vars.insert("COMMENTS".into(), comments_text.clone());
        vars.insert("HISTORY".into(), history_text.clone());
        if action == "adapt" {
            let count = settings.get("adaptSessionCount").i64().clamp(1, 100) as usize;
            let recent: Vec<Json> = self
                .store
                .list()
                .into_iter()
                .filter(|s| s.get("kind").str() != "adapt" && s.get("id").str() != sid)
                .take(count)
                .collect();
            vars.insert("SESSIONS".into(), prompt::format_sessions(&self.store, &recent, max * 3));
            vars.insert("CURRENT_STEERING".into(), prompt::format_steering_list(&settings));
        }

        let template = config::prompt_content(&settings, action)
            .filter(|t| !t.trim().is_empty())
            .ok_or_else(|| format!("No prompt named '{}' (${}). Add it in the Steering & prompts panel.", action, config::prompt_var(action)))?;
        let mut body = prompt::expand(&template, &vars, &settings);
        // Never silently drop context the template forgot to reference.
        let explicit_compare = !session.get("compare").get("from").str().is_empty();
        if !template.contains("COMPARE") && (matches!(action, "review" | "fix") || explicit_compare) && action != "adapt" {
            body = format!("{}\n\n{}", compare_text.trim_end(), body);
        }
        if !template.contains("DETAILS") && !details.trim().is_empty() {
            body.push_str(&format!("\n\n## Task\n{}", details));
        }
        if !template.contains("COMMENTS") && !comments_text.is_empty() {
            body.push_str(&format!("\n\n{}", comments_text));
        }
        if !template.contains("HISTORY") && !history_text.is_empty() {
            body.push_str(&format!("\n\n{}", history_text));
        }
        let prompt_text = match prompt_override {
            Some(p) if !p.trim().is_empty() => p.to_string(),
            _ => prompt::with_steering(&body, &settings, action),
        };
        vars.insert("PROMPT".into(), prompt_text.clone());
        let command_template = config::command_for(&settings, action);
        if command_template.trim().is_empty() {
            return Err(format!("No command configured for '{}'. Set agentCommand in Settings.", action));
        }
        let (argv, command) = self.command_argv(&settings, &command_template, &vars);
        let mut warnings = Vec::new();
        let total: usize = argv.iter().map(|a| a.len() + 1).sum();
        if cfg!(windows) && total > 30000 {
            warnings.push(format!("Command line is {} chars; Windows limits it to 32767. Use $PROMPT_FILE in the command or reduce historyMaxChars.", total));
        }
        if !command_template.contains("PROMPT") {
            warnings.push("The command template does not reference $PROMPT or $PROMPT_FILE.".into());
        }
        Ok(Prepared {
            n,
            prompt: prompt_text,
            command,
            command_template,
            argv,
            prompt_file,
            response_file,
            comment_ids,
            details,
            base,
            compare: crate::jobj! {"from" => cmp_from, "to" => cmp_to, "dots" => cmp_dots as i64},
            warnings,
        })
    }

    pub fn start_run(
        self: &Arc<Self>,
        sid: &str,
        action: &str,
        details: &str,
        prompt_override: Option<&str>,
        cols: u16,
        rows: u16,
    ) -> Result<Json, String> {
        let _g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut session = self.store.load(sid)?;
        let p = self.prepare_run(&session, action, details, prompt_override)?;
        let sdir = self.store.session_dir(sid)?;
        std::fs::create_dir_all(&sdir).map_err(|e| e.to_string())?;
        std::fs::write(&p.prompt_file, &p.prompt).map_err(|e| e.to_string())?;
        let _ = std::fs::write(sdir.join(round_file(p.n, "command.txt")), &p.command);
        let _ = std::fs::remove_file(&p.response_file);
        let settings = self.settings();
        let mut vars = self.base_vars();
        vars.insert("PROMPT_FILE".into(), p.prompt_file.to_string_lossy().into_owned());
        vars.insert("RESPONSE_FILE".into(), p.response_file.to_string_lossy().into_owned());
        vars.insert("SESSION_ID".into(), sid.to_string());
        vars.insert("SESSION_DIR".into(), sdir.to_string_lossy().into_owned());
        vars.insert("CONTEXT".into(), action.to_string());
        vars.insert("BASE".into(), p.base.clone());
        let n = p.n;
        let app = self.clone();
        let sid_s = sid.to_string();
        let term = self
            .terms
            .spawn(
                self.hub.clone(),
                SpawnOpts {
                    title: format!("{} #{}", action, n),
                    kind: "agent".into(),
                    display: p.command_template.clone(),
                    argv: p.argv.clone(),
                    cwd: self.root(),
                    env: Self::env_from_vars(&vars),
                    cols,
                    rows,
                    log: Some(sdir.join(round_file(n, "terminal.log"))),
                    session: Some((sid.to_string(), n as u32)),
                },
                Some(Box::new(move |_t: &Arc<Term>, code: i32| {
                    let _ = app.modify_session(&sid_s, |s| {
                        if let Some(r) = s.get_mut("rounds").and_then(|r| r.items_mut()).and_then(|v| v.iter_mut().find(|r| r.get("n").i64() == n)) {
                            r.set("ended", util::iso(util::now_ms()));
                            r.set("exitCode", code);
                            r.set("status", if code == 0 { "done" } else { "failed" });
                        }
                        Ok(())
                    });
                    app.store.event(&sid_s, jobj! {"type" => "round-ended", "round" => n, "exitCode" => code});
                    let _ = app.import_response(&sid_s, n, false);
                })),
            )
            .map_err(|e| format!("failed to start '{}': {}", p.argv.first().cloned().unwrap_or_default(), e))?;

        let steering = prompt::steering_for(&settings, action);
        let round = jobj! {
            "n" => n, "action" => action, "status" => "running", "started" => util::iso(util::now_ms()),
            "termId" => &term.id, "commandTemplate" => &p.command_template,
            "promptFile" => round_file(n, "prompt.md"), "commandFile" => round_file(n, "command.txt"),
            "logFile" => round_file(n, "terminal.log"), "responseFile" => round_file(n, "response.json"),
            "details" => &p.details, "base" => &p.base, "compare" => p.compare.clone(),
            "steering" => steering.iter().map(Json::from).collect::<Vec<_>>(),
            "commentIds" => p.comment_ids.iter().map(Json::from).collect::<Vec<_>>(),
            "edited" => prompt_override.map(|s| !s.trim().is_empty()).unwrap_or(false),
        };
        session.entry("rounds", Json::arr()).push(round);
        if let Some(cs) = session.get_mut("comments").and_then(|c| c.items_mut()) {
            for c in cs.iter_mut() {
                if p.comment_ids.iter().any(|id| id == c.get("id").str()) {
                    c.entry("sentInRounds", Json::arr()).push(n);
                }
            }
        }
        if session.get("base").str().is_empty() && action != "adapt" {
            session.set("base", p.base.as_str());
        }
        self.store.save(&mut session)?;
        self.store.event(
            sid,
            jobj! {"type" => "round-started", "round" => n, "action" => action, "command" => &p.command_template,
                   "promptFile" => round_file(n, "prompt.md"), "comments" => p.comment_ids.len(), "edited" => prompt_override.is_some()},
        );
        drop(_g);
        self.emit(jobj! {"type" => "session", "id" => sid});
        Ok(jobj! {"term" => term.info(), "round" => n, "warnings" => p.warnings.iter().map(Json::from).collect::<Vec<_>>()})
    }

    /// Read round-N.response.json (if new/changed) into the session.
    pub fn import_response(&self, sid: &str, n: i64, force: bool) -> Result<bool, String> {
        let sdir = self.store.session_dir(sid)?;
        let path = sdir.join(round_file(n, "response.json"));
        let Ok(meta) = std::fs::metadata(&path) else { return Ok(false) };
        let mtime = meta
            .modified()
            .ok()
            .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        {
            let s = self.store.load(sid)?;
            let r = s.get("rounds").items().iter().find(|r| r.get("n").i64() == n).cloned().unwrap_or_default();
            if !force && r.get("responseMtime").i64() as u64 == mtime {
                return Ok(false);
            }
        }
        let text = String::from_utf8_lossy(&std::fs::read(&path).map_err(|e| e.to_string())?).into_owned();
        if text.trim().is_empty() {
            return Ok(false);
        }
        let resp = prompt::parse_response(&text);
        let mut imported = 0usize;
        self.modify_session(sid, |s| {
            let action = s.get("rounds").items().iter().find(|r| r.get("n").i64() == n).map(|r| r.get("action").str().to_string()).unwrap_or_default();
            if let Some(r) = s.get_mut("rounds").and_then(|r| r.items_mut()).and_then(|v| v.iter_mut().find(|r| r.get("n").i64() == n)) {
                let mut rj = jobj! {"summary" => resp.get("summary").str()};
                if !resp.get("text").str().is_empty() {
                    rj.set("text", resp.get("text").str());
                }
                if action != "review" && !resp.get("comments").items().is_empty() {
                    rj.set("comments", resp.get("comments").clone());
                }
                r.set("response", rj);
                r.set("responseMtime", mtime);
            }
            if action == "review" {
                let cs = s.entry("comments", Json::arr()).items_mut().unwrap();
                cs.retain(|c| !(c.get("author").str() == "agent" && c.get("round").i64() == n && c.get("status").str() == "pending"));
                for c in resp.get("comments").items() {
                    if c.get("text").str().trim().is_empty() {
                        continue;
                    }
                    let file = c.get("file").str().trim_start_matches("./").replace('\\', "/");
                    cs.push(jobj! {
                        "id" => util::short_id(), "author" => "agent", "file" => file,
                        "line" => c.get("line").i64(), "endLine" => c.get("endLine").i64(),
                        "severity" => c.get("severity").str(), "text" => c.get("text").str(),
                        "status" => "pending", "round" => n, "created" => util::iso(util::now_ms()),
                    });
                    imported += 1;
                }
            }
            if action == "adapt" {
                let mut sugg = Vec::new();
                for x in resp.get("suggestions").items() {
                    let mut x = x.clone();
                    x.set("id", util::short_id());
                    x.set("status", "pending");
                    sugg.push(x);
                }
                imported = sugg.len();
                s.set("suggestions", sugg);
            }
            Ok(())
        })?;
        self.store.event(sid, jobj! {"type" => "response-imported", "round" => n, "items" => imported});
        Ok(true)
    }

    /// Poll response files of running agent terminals (interactive agents never exit).
    pub fn watch_responses(self: &Arc<Self>) {
        let app = self.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_secs(2));
            for t in app.terms.all() {
                if let (Some((sid, n)), None) = (&t.session, t.exit_code()) {
                    let _ = app.import_response(sid, *n as i64, false);
                }
            }
        });
    }

    pub fn spawn_plain(self: &Arc<Self>, title: &str, kind: &str, argv: Vec<String>, cols: u16, rows: u16, session: Option<&str>) -> Result<Arc<Term>, String> {
        let display = argv.join(" ");
        let log = session.and_then(|s| self.store.session_dir(s).ok()).map(|d| d.join(format!("{}-{}.log", kind, util::now_ms())));
        self.terms
            .spawn(
                self.hub.clone(),
                SpawnOpts { title: title.into(), kind: kind.into(), display, argv, cwd: self.root(), env: vec![], cols, rows, log, session: None },
                None,
            )
            .map_err(|e| e.to_string())
    }

    pub fn spawn_shell(self: &Arc<Self>, cols: u16, rows: u16) -> Result<Arc<Term>, String> {
        let settings = self.settings();
        let mut argv = config::str_list(settings.get("interactiveShell"));
        if argv.is_empty() {
            argv = config::str_list(config::defaults().get("interactiveShell"));
        }
        let name = Path::new(&argv[0]).file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "shell".into());
        self.spawn_plain(&name, "shell", argv, cols, rows, None)
    }

    /// Start the agent interactively in the active folder (terminal panel "+A").
    /// Uses agentTerminalCommand, or agentCommand with $PROMPT removed.
    pub fn spawn_agent_terminal(self: &Arc<Self>, cols: u16, rows: u16) -> Result<Arc<Term>, String> {
        let settings = self.settings();
        let mut vars = self.base_vars();
        vars.insert("CONTEXT".into(), "agent".into());
        let custom = settings.get("agentTerminalCommand").str().trim().to_string();
        let template = if custom.is_empty() {
            util::remove_var(settings.get("agentCommand").str(), "PROMPT")
        } else {
            custom
        };
        if template.trim().is_empty() {
            return Err("No agent command configured. Set 'Agent terminal command' in Settings.".into());
        }
        // An explicit $PROMPT in the terminal command receives the steering rules only.
        let steering = prompt::with_steering("", &settings, "agent");
        vars.insert("PROMPT".into(), steering.trim().to_string());
        let (argv, _cmd) = self.command_argv(&settings, &template, &vars);
        let name = template.split_whitespace().next().map(|s| s.rsplit(['/', '\\']).next().unwrap_or(s).to_string()).unwrap_or_else(|| "agent".into());
        self.terms
            .spawn(
                self.hub.clone(),
                SpawnOpts {
                    title: name,
                    kind: "agent".into(),
                    display: template.clone(),
                    argv,
                    cwd: self.root(),
                    env: Self::env_from_vars(&vars),
                    cols,
                    rows,
                    log: None,
                    session: None,
                },
                None,
            )
            .map_err(|e| format!("failed to start '{}': {}", template, e))
    }

    /// Run a user-defined hook (a shell command with optional $PROMPT) in a terminal.
    pub fn spawn_hook(self: &Arc<Self>, hook: &Json, event: &str, extra: &Json, session: Option<&str>, cols: u16, rows: u16) -> Result<Arc<Term>, String> {
        let settings = self.settings();
        let mut vars = self.base_vars();
        vars.insert("CONTEXT".into(), event.to_string());
        vars.insert("HOOK_EVENT".into(), event.to_string());
        for (k, v) in extra.entries() {
            if !k.is_empty() && k.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_') && k != "PROMPT" {
                let val = match v {
                    Json::Str(s) => s.clone(),
                    Json::Null => String::new(),
                    o => o.to_string(),
                };
                vars.insert(k.clone(), val);
            }
        }
        if let Some(sid) = session {
            if let Ok(d) = self.store.session_dir(sid) {
                vars.insert("SESSION_ID".into(), sid.to_string());
                vars.insert("SESSION_DIR".into(), d.to_string_lossy().into_owned());
            }
        }
        let tmp = self.data().join("tmp");
        let _ = std::fs::create_dir_all(&tmp);
        let prompt_file = tmp.join(format!("hook-{}-{}.prompt.md", event, util::now_ms()));
        let raw = hook.get("prompt").str();
        let prompt_text = if raw.trim().is_empty() { String::new() } else { prompt::with_steering(&prompt::expand(raw, &vars, &settings), &settings, event) };
        let _ = std::fs::write(&prompt_file, &prompt_text);
        vars.insert("PROMPT".into(), prompt_text);
        vars.insert("PROMPT_FILE".into(), prompt_file.to_string_lossy().into_owned());
        let template = hook.get("command").str();
        if template.trim().is_empty() {
            return Err(format!("hook '{}' has no command", hook.get("name").str()));
        }
        let (argv, _cmd) = self.command_argv(&settings, template, &vars);
        let log = session.and_then(|s| self.store.session_dir(s).ok()).map(|d| d.join(format!("hook-{}-{}.log", event, util::now_ms())));
        let name = if hook.get("name").str().is_empty() { template.to_string() } else { hook.get("name").str().to_string() };
        let sid_owned = session.map(|s| s.to_string());
        let app = self.clone();
        let ev = event.to_string();
        let hname = name.clone();
        let t = self
            .terms
            .spawn(
                self.hub.clone(),
                SpawnOpts {
                    title: format!("{}: {}", event, name),
                    kind: "hook".into(),
                    display: template.into(),
                    argv,
                    cwd: self.root(),
                    env: Self::env_from_vars(&vars),
                    cols,
                    rows,
                    log,
                    session: None,
                },
                Some(Box::new(move |_t: &Arc<Term>, code: i32| {
                    if let Some(sid) = sid_owned {
                        app.store.event(&sid, jobj! {"type" => "hook-finished", "event" => ev, "hook" => hname, "exitCode" => code});
                    }
                })),
            )
            .map_err(|e| e.to_string())?;
        if let Some(sid) = session {
            self.store.event(sid, jobj! {"type" => "hook-started", "event" => event, "hook" => name, "command" => template, "termId" => &t.id});
        }
        Ok(t)
    }

    pub fn cleanup(&self) -> usize {
        let days = self.settings().get("retentionDays").i64();
        let active = self.store.state().get("activeSession").str().to_string();
        let n = self.store.cleanup(days, &[active]);
        // temporary hook prompt files
        if let Ok(rd) = std::fs::read_dir(self.data().join("tmp")) {
            let cutoff = std::time::SystemTime::now() - std::time::Duration::from_secs(86400);
            for e in rd.flatten() {
                if e.metadata().and_then(|m| m.modified()).map(|m| m < cutoff).unwrap_or(false) {
                    let _ = if e.path().is_dir() { std::fs::remove_dir_all(e.path()) } else { std::fs::remove_file(e.path()) };
                }
            }
        }
        n
    }
}

/// Path string usable inside a POSIX shell command run by git (also on Windows/Git-for-Windows).
pub fn sh_path(p: &Path) -> String {
    util::quote(&p.to_string_lossy().replace('\\', "/"), QuoteStyle::Posix)
}
