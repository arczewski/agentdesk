//! Small helpers: time, randomness, ids, base64, quoting, text cleanup.

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// RFC3339 UTC timestamp from unix milliseconds.
pub fn iso(ms: u64) -> String {
    let secs = (ms / 1000) as i64;
    let days = secs.div_euclid(86400);
    let rem = secs.rem_euclid(86400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        y,
        m,
        d,
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60,
        ms % 1000
    )
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(windows)]
#[link(name = "advapi32")]
extern "system" {
    #[link_name = "SystemFunction036"]
    fn RtlGenRandom(buf: *mut u8, len: u32) -> u8;
}

/// Cryptographically secure random bytes from the OS.
pub fn rand_bytes(n: usize) -> Vec<u8> {
    let mut out = vec![0u8; n];
    #[cfg(unix)]
    {
        use std::io::Read;
        if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
            if f.read_exact(&mut out).is_ok() {
                return out;
            }
        }
    }
    #[cfg(windows)]
    {
        if unsafe { RtlGenRandom(out.as_mut_ptr(), n as u32) } != 0 {
            return out;
        }
    }
    // Fallback: SipHash keyed from std's OS-seeded RandomState.
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    let mut i = 0;
    let mut ctr = 0u64;
    while i < n {
        let mut h = RandomState::new().build_hasher();
        h.write_u64(ctr);
        h.write_u128(SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
        h.write_u32(std::process::id());
        for b in h.finish().to_le_bytes() {
            if i < n {
                out[i] = b;
                i += 1;
            }
        }
        ctr += 1;
    }
    out
}

pub fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{:02x}", x)).collect()
}

/// Random v4 UUID string.
pub fn uuid() -> String {
    let mut b = rand_bytes(16);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = hex(&b);
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

/// Short random id for comments, terminals, etc.
pub fn short_id() -> String {
    hex(&rand_bytes(6))
}

/// Ids we accept from the client for filesystem lookups (hex + dashes only).
pub fn valid_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-')
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn b64(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(B64[(n >> 18) as usize & 63] as char);
        out.push(B64[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { B64[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64[n as usize & 63] as char } else { '=' });
    }
    out
}

pub fn home_dir() -> PathBuf {
    #[cfg(windows)]
    let v = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"));
    #[cfg(not(windows))]
    let v = std::env::var_os("HOME");
    v.map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."))
}

/// Keep at most `max` bytes from the end of `s` (on a char boundary).
pub fn tail(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let mut start = s.len() - max;
    while !s.is_char_boundary(start) {
        start += 1;
    }
    format!("[…truncated…]\n{}", &s[start..])
}

/// Keep at most `max` bytes from the start of `s` (on a char boundary).
pub fn head(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n[…truncated…]", &s[..end])
}

/// Convert raw terminal output into readable plain text: strips escape
/// sequences, applies carriage returns/backspaces, collapses repeats.
pub fn clean_terminal_text(raw: &str) -> String {
    let mut lines: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut it = raw.chars().peekable();
    while let Some(c) = it.next() {
        match c {
            '\x1b' => match it.next() {
                Some('[') => {
                    // CSI: params/intermediates until final byte 0x40..0x7e
                    for d in it.by_ref() {
                        if ('\x40'..='\x7e').contains(&d) {
                            break;
                        }
                    }
                }
                Some(']') | Some('P') | Some('_') | Some('^') | Some('X') => {
                    // string until BEL or ESC \
                    while let Some(d) = it.next() {
                        if d == '\x07' {
                            break;
                        }
                        if d == '\x1b' {
                            it.next();
                            break;
                        }
                    }
                }
                Some('(') | Some(')') | Some('*') | Some('+') => {
                    it.next();
                }
                _ => {}
            },
            '\r' => {
                if it.peek() == Some(&'\n') {
                    continue;
                }
                cur.clear();
            }
            '\n' => {
                lines.push(std::mem::take(&mut cur).trim_end().to_string());
            }
            '\x08' => {
                cur.pop();
            }
            '\t' => cur.push_str("    "),
            c if (c as u32) < 0x20 || c == '\x7f' => {}
            c => cur.push(c),
        }
    }
    if !cur.is_empty() {
        lines.push(cur.trim_end().to_string());
    }
    let mut out: Vec<String> = Vec::new();
    let mut blank = 0;
    for l in lines {
        if l.is_empty() {
            blank += 1;
            if blank > 1 {
                continue;
            }
        } else {
            blank = 0;
        }
        if !l.is_empty() && out.last().map(|p| p == &l).unwrap_or(false) {
            continue;
        }
        out.push(l);
    }
    out.join("\n")
}

/// How substituted values are quoted when injected into a shell command.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum QuoteStyle {
    Posix,
    PowerShell,
    Cmd,
}

pub fn quote_style_for(shell0: &str) -> QuoteStyle {
    let s = shell0.to_ascii_lowercase();
    let base = s.rsplit(['/', '\\']).next().unwrap_or(&s);
    if base.starts_with("powershell") || base.starts_with("pwsh") {
        QuoteStyle::PowerShell
    } else if base == "cmd" || base == "cmd.exe" {
        QuoteStyle::Cmd
    } else {
        QuoteStyle::Posix
    }
}

pub fn quote(s: &str, style: QuoteStyle) -> String {
    match style {
        QuoteStyle::Posix => format!("'{}'", s.replace('\'', "'\\''")),
        QuoteStyle::PowerShell => {
            // Single-quoted literal; also normalise "smart" single quotes that PS treats as quotes.
            let mut o = String::from("'");
            for c in s.chars() {
                match c {
                    '\'' | '\u{2018}' | '\u{2019}' | '\u{201a}' | '\u{201b}' => {
                        o.push(c);
                        o.push(c);
                    }
                    _ => o.push(c),
                }
            }
            o.push('\'');
            o
        }
        QuoteStyle::Cmd => {
            // cmd.exe cannot carry newlines inside one argument: flatten them.
            let flat: String = s.replace("\r\n", " ").replace(['\n', '\r'], " ");
            format!("\"{}\"", flat.replace('"', "\"\"").replace('%', "%%"))
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Q {
    Out,
    Single,
    Double,
}

/// Quote/escape a substituted value for the shell quoting context it lands in.
fn quote_in(val: &str, style: QuoteStyle, q: Q) -> String {
    match (style, q) {
        (_, Q::Out) => quote(val, style),
        (QuoteStyle::Posix, Q::Double) => {
            let mut o = String::with_capacity(val.len());
            for c in val.chars() {
                if matches!(c, '\\' | '$' | '`' | '"') {
                    o.push('\\');
                }
                o.push(c);
            }
            o
        }
        (QuoteStyle::Posix, Q::Single) => val.replace('\'', "'\\''"),
        (QuoteStyle::PowerShell, Q::Double) => {
            let mut o = String::with_capacity(val.len());
            for c in val.chars() {
                if matches!(c, '`' | '$' | '"' | '\u{201c}' | '\u{201d}' | '\u{201e}') {
                    o.push('`');
                }
                o.push(c);
            }
            o
        }
        (QuoteStyle::PowerShell, Q::Single) => {
            let mut o = String::with_capacity(val.len());
            for c in val.chars() {
                o.push(c);
                if matches!(c, '\'' | '\u{2018}' | '\u{2019}' | '\u{201a}' | '\u{201b}') {
                    o.push(c);
                }
            }
            o
        }
        (QuoteStyle::Cmd, _) => val.replace("\r\n", " ").replace(['\n', '\r'], " ").replace('"', "\"\"").replace('%', "%%"),
    }
}

/// Expand `$NAME` / `${NAME}` occurrences using `lookup`. Unknown names are
/// left untouched (so the shell can still expand e.g. `$HOME`). When `style`
/// is set, the template is scanned with the shell's quoting rules and every
/// value is quoted/escaped for the context it lands in (unquoted, inside
/// '...' or inside "..."), so values can never break out into shell syntax.
pub fn expand_vars(template: &str, lookup: &dyn Fn(&str) -> Option<String>, style: Option<QuoteStyle>) -> String {
    let chars: Vec<char> = template.chars().collect();
    let mut out = String::with_capacity(template.len());
    let mut q = Q::Out;
    let esc = match style {
        Some(QuoteStyle::PowerShell) => Some('`'),
        Some(QuoteStyle::Posix) => Some('\\'),
        _ => None,
    };
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if let Some(st) = style {
            // track quoting state of the user's template
            if Some(c) == esc && q != Q::Single && i + 1 < chars.len() {
                out.push(c);
                out.push(chars[i + 1]);
                i += 2;
                continue;
            }
            match (c, q) {
                ('\'', Q::Out) if st != QuoteStyle::Cmd => q = Q::Single,
                ('\'', Q::Single) => {
                    if st == QuoteStyle::PowerShell && chars.get(i + 1) == Some(&'\'') {
                        out.push_str("''");
                        i += 2;
                        continue;
                    }
                    q = Q::Out
                }
                ('"', Q::Out) => q = Q::Double,
                ('"', Q::Double) => q = Q::Out,
                _ => {}
            }
        }
        if c == '$' && i + 1 < chars.len() {
            let (name, end) = if chars[i + 1] == '{' {
                let mut j = i + 2;
                while j < chars.len() && chars[j] != '}' {
                    j += 1;
                }
                if j < chars.len() {
                    (chars[i + 2..j].iter().collect::<String>(), j + 1)
                } else {
                    (String::new(), i + 1)
                }
            } else {
                let mut j = i + 1;
                while j < chars.len() && (chars[j].is_ascii_alphanumeric() || chars[j] == '_' || chars[j] == '-') {
                    j += 1;
                }
                // don't swallow trailing dashes ("$NAME-" means the variable followed by a dash)
                while j > i + 1 && chars[j - 1] == '-' {
                    j -= 1;
                }
                (chars[i + 1..j].iter().collect::<String>(), j)
            };
            if !name.is_empty() {
                if let Some(val) = lookup(&name) {
                    match style {
                        None => out.push_str(&val),
                        Some(st) => out.push_str(&quote_in(&val, st, q)),
                    }
                    i = end;
                    continue;
                }
            }
        }
        out.push(c);
        i += 1;
    }
    out
}

/// Remove every reference to `$NAME` from a command template, including
/// quoted forms (`"$NAME"`, `'${NAME}'`), e.g. to run an agent without a prompt.
pub fn remove_var(template: &str, name: &str) -> String {
    let mut s = template.to_string();
    for q in ["\"", "'"] {
        s = s.replace(&format!("{q}${name}{q}"), "").replace(&format!("{q}${{{name}}}{q}"), "");
    }
    s = s.replace(&format!("${{{name}}}"), "");
    let pat = format!("${name}");
    let mut out = String::new();
    let mut rest = s.as_str();
    while let Some(i) = rest.find(&pat) {
        let after = &rest[i + pat.len()..];
        let boundary = !after.chars().next().map(|c| c.is_ascii_alphanumeric() || c == '_').unwrap_or(false);
        out.push_str(&rest[..i]);
        if !boundary {
            out.push_str(&pat);
        }
        rest = after;
    }
    out.push_str(rest);
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Windows CreateProcess command-line quoting for one argument (MSVCRT rules).
#[allow(dead_code)]
pub fn quote_win_arg(a: &str) -> String {
    if !a.is_empty() && !a.contains([' ', '\t', '"', '\n', '\x0b']) {
        return a.to_string();
    }
    let mut s = String::from("\"");
    let mut bs = 0;
    for c in a.chars() {
        if c == '\\' {
            bs += 1;
        } else if c == '"' {
            s.push_str(&"\\".repeat(bs * 2 + 1));
            s.push('"');
            bs = 0;
        } else {
            s.push_str(&"\\".repeat(bs));
            s.push(c);
            bs = 0;
        }
    }
    s.push_str(&"\\".repeat(bs * 2));
    s.push('"');
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn vars() {
        let lk = |n: &str| match n {
            "PROMPT" => Some("it's \"x\" $(rm -rf ~) `id`".to_string()),
            "SEC_PROMPT" => Some("S".to_string()),
            _ => None,
        };
        let p = QuoteStyle::Posix;
        assert_eq!(expand_vars("run $PROMPT now", &lk, Some(p)), "run 'it'\\''s \"x\" $(rm -rf ~) `id`' now");
        assert_eq!(expand_vars("run \"pre: $PROMPT\"", &lk, Some(p)), "run \"pre: it's \\\"x\\\" \\$(rm -rf ~) \\`id\\`\"");
        assert_eq!(expand_vars("run 'a $PROMPT'", &lk, Some(p)), "run 'a it'\\''s \"x\" $(rm -rf ~) `id`'");
        assert_eq!(expand_vars("a ${PROMPT}b $HOME $SEC_PROMPT-", &lk, None), "a it's \"x\" $(rm -rf ~) `id`b $HOME S-");
        let ps = QuoteStyle::PowerShell;
        assert_eq!(expand_vars("x \"$PROMPT\"", &lk, Some(ps)), "x \"it's `\"x`\" `$(rm -rf ~) ``id``\"");
        assert_eq!(expand_vars("x $PROMPT", &lk, Some(ps)), "x 'it''s \"x\" $(rm -rf ~) `id`'");
        assert_eq!(quote("a'b\nc", ps), "'a''b\nc'");
    }
    #[cfg(unix)]
    #[test]
    fn shell_roundtrip() {
        let nasty = "a'b\"c $(echo PWNED) `echo PWNED` \\ $HOME \n line2 ' \" end";
        let lk = |n: &str| if n == "PROMPT" { Some(nasty.to_string()) } else { None };
        for (tpl, prefix) in [("printf %s $PROMPT", ""), ("printf %s \"pre:$PROMPT\"", "pre:"), ("printf %s 'pre:$PROMPT'", "pre:")] {
            let cmd = expand_vars(tpl, &lk, Some(QuoteStyle::Posix));
            let out = std::process::Command::new("/bin/sh").arg("-c").arg(&cmd).output().unwrap();
            assert_eq!(String::from_utf8_lossy(&out.stdout), format!("{}{}", prefix, nasty), "template {}", tpl);
        }
    }

    #[test]
    fn remove() {
        assert_eq!(remove_var("claude $PROMPT", "PROMPT"), "claude");
        assert_eq!(remove_var("kiro-cli chat \"$PROMPT\" --x $PROMPT_FILE", "PROMPT"), "kiro-cli chat --x $PROMPT_FILE");
        assert_eq!(remove_var("a '${PROMPT}' b", "PROMPT"), "a b");
    }

    #[test]
    fn clean() {
        assert_eq!(clean_terminal_text("\x1b[31mred\x1b[0m\r\nab\rcd\nx\x08y"), "red\ncd\ny");
    }
    #[test]
    fn time() {
        assert_eq!(iso(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(&iso(1_700_000_000_000)[..19], "2023-11-14T22:13:20");
    }
}
