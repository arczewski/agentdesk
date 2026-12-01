//! Session storage under <project>/.agentdesk/sessions/<guid>/
//!   session.json        – metadata, comments (with status history), rounds
//!   events.jsonl        – append-only audit log of everything that happened
//!   round-N.prompt.md   – exact prompt sent to the agent
//!   round-N.command.txt – exact command line executed
//!   round-N.terminal.log– raw terminal output
//!   round-N.response.json – what the agent wrote back

use crate::config;
use crate::json::Json;
use crate::jobj;
use crate::util;
use std::io::Write;
use std::path::PathBuf;

pub struct Store {
    dir: std::sync::Mutex<PathBuf>,
}

impl Store {
    pub fn new(dir: PathBuf) -> Store {
        Store { dir: std::sync::Mutex::new(dir) }
    }

    pub fn dir(&self) -> PathBuf {
        self.dir.lock().unwrap().clone()
    }

    pub fn set_dir(&self, dir: PathBuf) {
        *self.dir.lock().unwrap() = dir;
    }

    pub fn ensure(&self) {
        let _ = std::fs::create_dir_all(self.sessions_dir());
        let gi = self.dir().join(".gitignore");
        let cur = std::fs::read_to_string(&gi).unwrap_or_default();
        if cur.is_empty() {
            let _ = std::fs::write(
                &gi,
                "# agentdesk: settings.json is meant to be shared; sessions/state/tmp are local\nsessions/\nstate.json\ntmp/\n",
            );
        } else if !cur.lines().any(|l| l.trim() == "tmp/") {
            let _ = std::fs::write(&gi, format!("{}{}tmp/\n", cur, if cur.ends_with('\n') { "" } else { "\n" }));
        }
    }

    pub fn sessions_dir(&self) -> PathBuf {
        self.dir().join("sessions")
    }

    pub fn session_dir(&self, id: &str) -> Result<PathBuf, String> {
        if !util::valid_id(id) {
            return Err("invalid session id".into());
        }
        Ok(self.sessions_dir().join(id))
    }

    pub fn load(&self, id: &str) -> Result<Json, String> {
        let p = self.session_dir(id)?.join("session.json");
        let s = std::fs::read_to_string(&p).map_err(|_| format!("session {} not found", id))?;
        Json::parse(&s)
    }

    pub fn save(&self, s: &mut Json) -> Result<(), String> {
        let id = s.get("id").str().to_string();
        let dir = self.session_dir(&id)?;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        s.set("updated", util::iso(util::now_ms()));
        config::write_atomic(&dir.join("session.json"), s.pretty().as_bytes())
    }

    pub fn event(&self, id: &str, mut ev: Json) {
        let Ok(dir) = self.session_dir(id) else { return };
        let _ = std::fs::create_dir_all(&dir);
        ev.set("at", util::iso(util::now_ms()));
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("events.jsonl")) {
            let _ = writeln!(f, "{}", ev);
        }
    }

    pub fn events(&self, id: &str) -> Vec<Json> {
        let Ok(dir) = self.session_dir(id) else { return vec![] };
        std::fs::read_to_string(dir.join("events.jsonl"))
            .unwrap_or_default()
            .lines()
            .filter_map(|l| Json::parse(l).ok())
            .collect()
    }

    pub fn create(&self, kind: &str, title: &str, extra: Json) -> Result<Json, String> {
        let id = util::uuid();
        let now = util::iso(util::now_ms());
        let mut s = jobj! {
            "id" => &id, "kind" => kind, "title" => title, "status" => "active",
            "created" => &now, "updated" => &now,
            "comments" => Json::arr(), "rounds" => Json::arr(),
        };
        for (k, v) in extra.entries() {
            s.set(k, v.clone());
        }
        self.save(&mut s)?;
        self.event(&id, jobj! {"type" => "session-created", "kind" => kind, "title" => title, "data" => extra});
        Ok(s)
    }

    pub fn list(&self) -> Vec<Json> {
        let mut out = Vec::new();
        if let Ok(rd) = std::fs::read_dir(self.sessions_dir()) {
            for e in rd.flatten() {
                let p = e.path().join("session.json");
                if let Ok(s) = std::fs::read_to_string(&p) {
                    if let Ok(v) = Json::parse(&s) {
                        out.push(v);
                    }
                }
            }
        }
        out.sort_by(|a, b| b.get("updated").str().cmp(a.get("updated").str()));
        out
    }

    pub fn read_file(&self, id: &str, name: &str) -> Option<String> {
        if name.contains(['/', '\\']) || name.contains("..") {
            return None;
        }
        let p = self.session_dir(id).ok()?.join(name);
        std::fs::read(p).ok().map(|b| String::from_utf8_lossy(&b).into_owned())
    }

    /// Delete sessions not updated for `days` days. Returns the number removed.
    pub fn cleanup(&self, days: i64, keep: &[String]) -> usize {
        if days <= 0 {
            return 0;
        }
        let cutoff = std::time::SystemTime::now() - std::time::Duration::from_secs(days as u64 * 86400);
        let mut n = 0;
        if let Ok(rd) = std::fs::read_dir(self.sessions_dir()) {
            for e in rd.flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                if !util::valid_id(&name) || keep.contains(&name) {
                    continue;
                }
                let m = std::fs::metadata(e.path().join("session.json")).and_then(|m| m.modified());
                if let Ok(m) = m {
                    if m < cutoff && std::fs::remove_dir_all(e.path()).is_ok() {
                        n += 1;
                    }
                }
            }
        }
        n
    }

    pub fn state(&self) -> Json {
        config::load(&self.dir().join("state.json"))
    }
    pub fn set_state(&self, k: &str, v: Json) {
        let mut s = self.state();
        s.set(k, v);
        let _ = config::save(&self.dir().join("state.json"), &s);
    }
}
