//! Tiny HTTP/1.1 server on std::net: keep-alive, Content-Length bodies,
//! Server-Sent Events. Intended for 127.0.0.1 only.

use crate::json::Json;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::time::Duration;

const MAX_HEADER: usize = 64 * 1024;
const MAX_BODY: usize = 64 * 1024 * 1024;

pub struct Request {
    pub method: String,
    pub path: String,
    pub query: HashMap<String, String>,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

impl Request {
    pub fn q(&self, k: &str) -> &str {
        self.query.get(k).map(|s| s.as_str()).unwrap_or("")
    }
    pub fn header(&self, k: &str) -> &str {
        self.headers.get(k).map(|s| s.as_str()).unwrap_or("")
    }
    pub fn json(&self) -> Json {
        std::str::from_utf8(&self.body).ok().and_then(|s| Json::parse(s).ok()).unwrap_or(Json::Null)
    }
    pub fn cookie(&self, name: &str) -> Option<String> {
        for part in self.header("cookie").split(';') {
            let mut kv = part.trim().splitn(2, '=');
            if kv.next() == Some(name) {
                return kv.next().map(|s| s.to_string());
            }
        }
        None
    }
}

pub struct Response {
    pub status: u16,
    pub ctype: String,
    pub body: Vec<u8>,
    pub headers: Vec<(String, String)>,
}

impl Response {
    pub fn json(v: &Json) -> Response {
        Response::bytes(200, "application/json; charset=utf-8", v.to_string().into_bytes())
    }
    pub fn err(status: u16, msg: &str) -> Response {
        let mut r = Response::json(&crate::jobj! {"error" => msg});
        r.status = status;
        r
    }
    pub fn bytes(status: u16, ctype: &str, body: Vec<u8>) -> Response {
        Response { status, ctype: ctype.to_string(), body, headers: Vec::new() }
    }
    pub fn redirect(to: &str) -> Response {
        let mut r = Response::bytes(302, "text/plain", Vec::new());
        r.headers.push(("Location".into(), to.into()));
        r
    }
    pub fn with_header(mut self, k: &str, v: &str) -> Response {
        self.headers.push((k.into(), v.into()));
        self
    }
}

pub enum Reply {
    Resp(Response),
    /// Stream server-sent events: each received string is one `data:` payload.
    Sse(Receiver<String>),
}

impl From<Response> for Reply {
    fn from(r: Response) -> Reply {
        Reply::Resp(r)
    }
}

pub type Handler = Arc<dyn Fn(&Request) -> Reply + Send + Sync>;

pub fn serve(listener: TcpListener, handler: Handler) {
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let h = handler.clone();
        std::thread::spawn(move || {
            let _ = handle_conn(stream, h);
        });
    }
}

fn reason(code: u16) -> &'static str {
    match code {
        200 => "OK",
        204 => "No Content",
        302 => "Found",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        413 => "Payload Too Large",
        _ => "Error",
    }
}

fn percent_decode(s: &str, plus_space: bool) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' if i + 2 < b.len() => {
                let h = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|x| u8::from_str_radix(x, 16).ok());
                if let Some(v) = h {
                    out.push(v);
                    i += 3;
                    continue;
                }
                out.push(b'%');
            }
            b'+' if plus_space => out.push(b' '),
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn read_request(r: &mut BufReader<TcpStream>) -> std::io::Result<Option<Request>> {
    let mut line = String::new();
    let mut total = 0usize;
    // skip stray blank lines between keep-alive requests
    loop {
        line.clear();
        let n = r.read_line(&mut line)?;
        if n == 0 {
            return Ok(None);
        }
        total += n;
        if !line.trim().is_empty() {
            break;
        }
        if total > MAX_HEADER {
            return Ok(None);
        }
    }
    let mut parts = line.trim_end().splitn(3, ' ');
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("/").to_string();
    let mut headers = HashMap::new();
    loop {
        line.clear();
        let n = r.read_line(&mut line)?;
        if n == 0 {
            return Ok(None);
        }
        total += n;
        if total > MAX_HEADER {
            return Err(std::io::Error::other("headers too large"));
        }
        let l = line.trim_end();
        if l.is_empty() {
            break;
        }
        if let Some((k, v)) = l.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let len: usize = headers.get("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
    if len > MAX_BODY {
        return Err(std::io::Error::other("body too large"));
    }
    if headers.contains_key("transfer-encoding") {
        return Err(std::io::Error::other("chunked bodies not supported"));
    }
    let mut body = vec![0u8; len];
    r.read_exact(&mut body)?;
    let (path, qs) = match target.split_once('?') {
        Some((p, q)) => (p.to_string(), q.to_string()),
        None => (target.clone(), String::new()),
    };
    let mut query = HashMap::new();
    for kv in qs.split('&').filter(|s| !s.is_empty()) {
        let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
        query.insert(percent_decode(k, true), percent_decode(v, true));
    }
    Ok(Some(Request { method, path: percent_decode(&path, false), query, headers, body }))
}

fn write_response(s: &mut TcpStream, r: &Response) -> std::io::Result<()> {
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\
         Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\n\
         Referrer-Policy: no-referrer\r\n",
        r.status,
        reason(r.status),
        r.ctype,
        r.body.len()
    );
    for (k, v) in &r.headers {
        head.push_str(k);
        head.push_str(": ");
        head.push_str(v);
        head.push_str("\r\n");
    }
    head.push_str("\r\n");
    s.write_all(head.as_bytes())?;
    s.write_all(&r.body)?;
    s.flush()
}

fn handle_conn(stream: TcpStream, handler: Handler) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(120)))?;
    let _ = stream.set_nodelay(true);
    let mut writer = stream.try_clone()?;
    let mut reader = BufReader::new(stream);
    loop {
        let req = match read_request(&mut reader) {
            Ok(Some(r)) => r,
            Ok(None) => return Ok(()),
            Err(e) => {
                let _ = write_response(&mut writer, &Response::err(400, &e.to_string()));
                return Ok(());
            }
        };
        let close = req.header("connection").eq_ignore_ascii_case("close");
        let reply = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| handler(&req)))
            .unwrap_or_else(|_| Reply::Resp(Response::err(500, "internal error")));
        match reply {
            Reply::Resp(r) => {
                write_response(&mut writer, &r)?;
                if close {
                    return Ok(());
                }
            }
            Reply::Sse(rx) => {
                writer.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\n\
                      Connection: keep-alive\r\nX-Content-Type-Options: nosniff\r\n\r\n: hello\n\n",
                )?;
                writer.flush()?;
                loop {
                    match rx.recv_timeout(Duration::from_secs(15)) {
                        Ok(msg) => {
                            let mut out = String::with_capacity(msg.len() + 16);
                            for l in msg.split('\n') {
                                out.push_str("data: ");
                                out.push_str(l);
                                out.push('\n');
                            }
                            out.push('\n');
                            writer.write_all(out.as_bytes())?;
                            writer.flush()?;
                        }
                        Err(RecvTimeoutError::Timeout) => {
                            writer.write_all(b": ping\n\n")?;
                            writer.flush()?;
                        }
                        Err(RecvTimeoutError::Disconnected) => return Ok(()),
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn decode() {
        assert_eq!(super::percent_decode("a%20b+c%2", true), "a b c%2");
        assert_eq!(super::percent_decode("%e2%82%ac", false), "€");
    }
}
