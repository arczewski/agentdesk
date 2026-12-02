//! Web UI compiled into the binary (no files are read from disk at runtime).

pub const INDEX: &str = include_str!("../web/index.html");

const FILES: &[(&str, &str, &str)] = &[
    ("style.css", "text/css; charset=utf-8", include_str!("../web/style.css")),
    ("js/icons.js", "text/javascript; charset=utf-8", include_str!("../web/js/icons.js")),
    ("js/keys.js", "text/javascript; charset=utf-8", include_str!("../web/js/keys.js")),
    ("js/highlight.js", "text/javascript; charset=utf-8", include_str!("../web/js/highlight.js")),
    ("js/compare.js", "text/javascript; charset=utf-8", include_str!("../web/js/compare.js")),
    ("js/util.js", "text/javascript; charset=utf-8", include_str!("../web/js/util.js")),
    ("js/term.js", "text/javascript; charset=utf-8", include_str!("../web/js/term.js")),
    ("js/app.js", "text/javascript; charset=utf-8", include_str!("../web/js/app.js")),
    ("js/explorer.js", "text/javascript; charset=utf-8", include_str!("../web/js/explorer.js")),
    ("js/editor.js", "text/javascript; charset=utf-8", include_str!("../web/js/editor.js")),
    ("js/diff.js", "text/javascript; charset=utf-8", include_str!("../web/js/diff.js")),
    ("js/git.js", "text/javascript; charset=utf-8", include_str!("../web/js/git.js")),
    ("js/review.js", "text/javascript; charset=utf-8", include_str!("../web/js/review.js")),
    ("js/steering.js", "text/javascript; charset=utf-8", include_str!("../web/js/steering.js")),
    ("js/settings.js", "text/javascript; charset=utf-8", include_str!("../web/js/settings.js")),
];

pub fn get(name: &str) -> Option<(&'static str, &'static [u8])> {
    FILES.iter().find(|(n, _, _)| *n == name).map(|(_, ct, body)| (*ct, body.as_bytes()))
}
