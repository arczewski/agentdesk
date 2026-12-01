//! Terminal sessions backed by PTYs, plus the event hub that streams their
//! output to the browser over a single SSE connection.

use crate::json::Json;
use crate::jobj;
use crate::pty::{self, PtyHandle};
use crate::util;
use std::collections::VecDeque;
use std::fs::File;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};

const RING_CAP: usize = 2 * 1024 * 1024;

#[derive(Default)]
pub struct Hub {
    subs: Mutex<Vec<Sender<String>>>,
}

impl Hub {
    pub fn subscribe(&self) -> Receiver<String> {
        let (tx, rx) = channel();
        self.subs.lock().unwrap().push(tx);
        rx
    }
    pub fn send(&self, ev: &Json) {
        let s = ev.to_string();
        self.subs.lock().unwrap().retain(|tx| tx.send(s.clone()).is_ok());
    }
}

struct Ring {
    data: VecDeque<u8>,
    total: u64,
}

pub struct SpawnOpts {
    pub title: String,
    pub kind: String,
    pub display: String,
    pub argv: Vec<String>,
    pub cwd: PathBuf,
    pub env: Vec<(String, String)>,
    pub cols: u16,
    pub rows: u16,
    pub log: Option<PathBuf>,
    pub session: Option<(String, u32)>,
}

pub type ExitFn = Box<dyn FnOnce(&Arc<Term>, i32) + Send>;

pub struct Term {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub display: String,
    pub cwd: String,
    pub session: Option<(String, u32)>,
    pub started: u64,
    writer: Mutex<File>,
    handle: Arc<dyn PtyHandle>,
    ring: Mutex<Ring>,
    log: Mutex<Option<File>>,
    reader_done: AtomicBool,
    pub exit: Mutex<Option<i32>>,
}

impl Term {
    pub fn write(&self, data: &[u8]) -> std::io::Result<()> {
        let mut w = self.writer.lock().unwrap();
        w.write_all(data)?;
        w.flush()
    }
    pub fn resize(&self, cols: u16, rows: u16) {
        self.handle.resize(cols.max(2), rows.max(2));
    }
    pub fn kill(&self) {
        if self.exit.lock().unwrap().is_none() {
            self.handle.kill();
        }
    }
    pub fn snapshot(&self) -> (Vec<u8>, u64) {
        let r = self.ring.lock().unwrap();
        (r.data.iter().copied().collect(), r.total)
    }
    pub fn exit_code(&self) -> Option<i32> {
        *self.exit.lock().unwrap()
    }
    pub fn info(&self) -> Json {
        jobj! {
            "id" => &self.id, "title" => &self.title, "kind" => &self.kind, "command" => &self.display,
            "cwd" => &self.cwd, "started" => self.started, "pid" => self.handle.pid(),
            "exitCode" => self.exit_code(),
            "running" => self.exit_code().is_none(),
            "session" => self.session.as_ref().map(|(s, _)| s.clone()),
            "round" => self.session.as_ref().map(|(_, r)| *r),
        }
    }
}

#[derive(Default)]
pub struct Terms {
    list: Mutex<Vec<Arc<Term>>>,
}

impl Terms {
    pub fn get(&self, id: &str) -> Option<Arc<Term>> {
        self.list.lock().unwrap().iter().find(|t| t.id == id).cloned()
    }
    pub fn all(&self) -> Vec<Arc<Term>> {
        self.list.lock().unwrap().clone()
    }
    pub fn remove(&self, id: &str) {
        let t = self.get(id);
        if let Some(t) = t {
            t.kill();
        }
        self.list.lock().unwrap().retain(|t| t.id != id);
    }

    pub fn spawn(&self, hub: Arc<Hub>, o: SpawnOpts, on_exit: Option<ExitFn>) -> std::io::Result<Arc<Term>> {
        let mut env = o.env.clone();
        env.push(("TERM".into(), "xterm-256color".into()));
        env.push(("COLORTERM".into(), "truecolor".into()));
        env.push(("AGENTDESK".into(), "1".into()));
        let (mut reader, writer, handle) = pty::spawn(&o.argv, &o.cwd, &env, o.cols, o.rows)?;
        let log = match &o.log {
            Some(p) => {
                if let Some(d) = p.parent() {
                    let _ = std::fs::create_dir_all(d);
                }
                std::fs::OpenOptions::new().create(true).append(true).open(p).ok()
            }
            None => None,
        };
        let term = Arc::new(Term {
            id: util::short_id(),
            title: o.title,
            kind: o.kind,
            display: o.display,
            cwd: o.cwd.to_string_lossy().into_owned(),
            session: o.session,
            started: util::now_ms(),
            writer: Mutex::new(writer),
            handle: handle.clone(),
            ring: Mutex::new(Ring { data: VecDeque::new(), total: 0 }),
            log: Mutex::new(log),
            reader_done: AtomicBool::new(false),
            exit: Mutex::new(None),
        });
        self.list.lock().unwrap().push(term.clone());
        hub.send(&jobj! {"type" => "term-new", "term" => term.info()});

        // reader thread
        {
            let t = term.clone();
            let hub = hub.clone();
            std::thread::spawn(move || {
                let mut buf = vec![0u8; 64 * 1024];
                loop {
                    let n = match reader.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    let chunk = &buf[..n];
                    let seq = {
                        let mut r = t.ring.lock().unwrap();
                        let seq = r.total;
                        r.data.extend(chunk.iter().copied());
                        let over = r.data.len().saturating_sub(RING_CAP);
                        if over > 0 {
                            r.data.drain(..over);
                        }
                        r.total += n as u64;
                        seq
                    };
                    if let Some(f) = t.log.lock().unwrap().as_mut() {
                        let _ = f.write_all(chunk);
                    }
                    hub.send(&jobj! {"type" => "term-out", "id" => &t.id, "seq" => seq, "data" => util::b64(chunk)});
                }
                t.reader_done.store(true, Ordering::SeqCst);
            });
        }
        // waiter thread
        {
            let t = term.clone();
            std::thread::spawn(move || {
                let code = handle.wait();
                for _ in 0..40 {
                    if t.reader_done.load(Ordering::SeqCst) {
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(25));
                }
                *t.exit.lock().unwrap() = Some(code);
                if let Some(f) = t.log.lock().unwrap().as_mut() {
                    let _ = f.flush();
                }
                hub.send(&jobj! {"type" => "term-exit", "id" => &t.id, "code" => code});
                if let Some(cb) = on_exit {
                    cb(&t, code);
                }
            });
        }
        Ok(term)
    }
}
