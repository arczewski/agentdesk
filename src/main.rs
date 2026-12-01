//! agentdesk — a review-first workbench for agent-driven development.
//!
//! Usage: agentdesk [PROJECT_DIR] [--port N] [--no-open]
//!
//! Starts a local web UI bound to 127.0.0.1 (random token-protected URL)
//! and opens it in the default browser.

mod api;
mod app;
mod assets;
mod config;
mod git;
mod http;
mod json;
mod prompt;
mod pty;
mod store;
mod term;
mod util;

use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::Arc;

fn usage() -> ! {
    println!(
        "agentdesk {}\n\nUsage: agentdesk [PROJECT_DIR] [--port N] [--no-open] [--bind ADDR] [--allow-host HOST:PORT]\n\n  PROJECT_DIR            folder to open (default: current directory)\n  --port N               port to listen on (default: random free port)\n  --no-open              do not launch a browser, just print the URL\n  --bind ADDR            listen address (default 127.0.0.1; use 0.0.0.0 only inside a container)\n  --allow-host HOST:PORT extra accepted Host header, e.g. when a container port is mapped to another host port (repeatable)\n\nEnvironment: AGENTDESK_BIND, AGENTDESK_PORT, AGENTDESK_ALLOW_HOSTS (comma separated), AGENTDESK_TOKEN (fixed token, 32+ chars)\n",
        env!("CARGO_PKG_VERSION")
    );
    std::process::exit(0)
}

fn open_browser(url: &str, custom: &str) {
    let r = if !custom.trim().is_empty() {
        let cmd = custom.replace("$URL", url);
        if cfg!(windows) {
            std::process::Command::new("cmd").args(["/C", &cmd]).spawn()
        } else {
            std::process::Command::new("/bin/sh").args(["-c", &cmd]).spawn()
        }
    } else if cfg!(target_os = "macos") {
        std::process::Command::new("open").arg(url).spawn()
    } else if cfg!(windows) {
        std::process::Command::new("rundll32").args(["url.dll,FileProtocolHandler", url]).spawn()
    } else {
        std::process::Command::new("xdg-open").arg(url).spawn()
    };
    if let Err(e) = r {
        eprintln!("could not open a browser ({}); open the URL manually.", e);
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    // Helper mode used as GIT_SEQUENCE_EDITOR for interactive rebases:
    //   agentdesk --write-todo <prepared-todo> <git-todo-file>
    if args.len() >= 4 && args[1] == "--write-todo" {
        match std::fs::copy(&args[2], &args[3]) {
            Ok(_) => std::process::exit(0),
            Err(e) => {
                eprintln!("agentdesk --write-todo: {}", e);
                std::process::exit(1)
            }
        }
    }
    let mut dir: Option<PathBuf> = None;
    let mut port: u16 = std::env::var("AGENTDESK_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(0);
    let mut open = true;
    let mut bind = std::env::var("AGENTDESK_BIND").unwrap_or_else(|_| "127.0.0.1".into());
    let mut extra_hosts: Vec<String> = std::env::var("AGENTDESK_ALLOW_HOSTS")
        .unwrap_or_default()
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "-h" | "--help" => usage(),
            "-V" | "--version" => {
                println!("agentdesk {}", env!("CARGO_PKG_VERSION"));
                return;
            }
            "--port" => {
                i += 1;
                port = args.get(i).and_then(|p| p.parse().ok()).unwrap_or_else(|| usage());
            }
            "--no-open" => open = false,
            "--bind" => {
                i += 1;
                bind = args.get(i).cloned().unwrap_or_else(|| usage());
            }
            "--allow-host" => {
                i += 1;
                extra_hosts.push(args.get(i).cloned().unwrap_or_else(|| usage()));
            }
            a if a.starts_with('-') => usage(),
            a => dir = Some(PathBuf::from(a)),
        }
        i += 1;
    }
    let dir = dir.unwrap_or_else(|| std::env::current_dir().expect("cwd"));
    let dir = match dir.canonicalize() {
        Ok(d) if d.is_dir() => d,
        _ => {
            eprintln!("not a directory: {}", dir.display());
            std::process::exit(2)
        }
    };
    // Open the repository root when pointed inside a git repo.
    let home = git::toplevel(&dir).unwrap_or(dir);
    #[cfg(windows)]
    let home = PathBuf::from(home.to_string_lossy().trim_start_matches(r"\\?\").to_string());

    let token = match std::env::var("AGENTDESK_TOKEN") {
        Ok(t) if t.len() >= 32 && t.chars().all(|c| c.is_ascii_alphanumeric()) => t,
        Ok(_) => {
            eprintln!("AGENTDESK_TOKEN must be at least 32 alphanumeric characters");
            std::process::exit(2)
        }
        Err(_) => util::hex(&util::rand_bytes(24)),
    };
    let mut a = app::App::new(home.clone(), token.clone());
    a.extra_hosts = extra_hosts;
    let app = Arc::new(a);
    app.store.ensure();
    app.add_recent(&home);
    let listener = match TcpListener::bind((bind.as_str(), port)) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("cannot listen on {}:{}: {}", bind, port, e);
            std::process::exit(1)
        }
    };
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(port);
    *app.port.lock().unwrap() = port;

    let removed = app.cleanup();
    if removed > 0 {
        println!("cleaned up {} old session(s)", removed);
    }
    {
        let a = app.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_secs(6 * 3600));
            a.cleanup();
        });
    }
    app.watch_responses();

    let url = format!("http://127.0.0.1:{}/?token={}", port, token);
    println!("agentdesk {} — project: {}", env!("CARGO_PKG_VERSION"), home.display());
    if bind != "127.0.0.1" && bind != "localhost" && bind != "::1" {
        println!("WARNING: listening on {} — anyone who can reach this port and knows the token can run commands as this user.", bind);
    }
    println!("Open: {}", url);
    println!("(Ctrl+C to quit)");
    if open {
        open_browser(&url, app.settings().get("browserCommand").str());
    }
    let a = app.clone();
    let handler: http::Handler = Arc::new(move |req| api::handle(&a, req));
    http::serve(listener, handler);
}
