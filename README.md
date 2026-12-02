# agentdesk

A review-first workbench for agent-driven development. Open it on a project
folder, prompt agents (claude, kiro-cli, pi, …), review what they did, leave
line comments, send them back for a fix or a re-review — and keep the full
history so the steering rules can be improved over time.

## Why this stack

| Requirement | Choice |
|---|---|
| Minimal supply chain | **Rust standard library only — zero crates** (`[dependencies]` is empty). UI is vanilla HTML/CSS/JS with **no npm packages, no CDN**. Everything is embedded in one binary. |
| Cross-platform GUI | The binary serves the UI on `127.0.0.1` and opens your browser. Native GUI crates (egui, iced, Tauri) each pull in 150–400 transitive crates. |
| Embedded agent terminal | Hand-written PTY layer: `posix_openpt` on macOS/Linux, **ConPTY** on Windows 10 1809+, plus a from-scratch xterm-compatible terminal emulator in `web/js/term.js` (no xterm.js). |
| Auditability | ~5k lines of Rust + ~4k lines of JS/CSS, all in this repo. Icons are hand-drawn inline SVG (`web/js/icons.js`). |

Release binary: ~1.1 MB.

## Build & run

Requires only a Rust toolchain (`rustup`). Build on each target OS:

```bash
cargo build --release
```

```bash
./target/release/agentdesk /path/to/project
```

Options: `--port N` (default: random free port), `--no-open` (just print the URL),
`--bind ADDR` (default `127.0.0.1`; use `0.0.0.0` only inside a container),
`--allow-host HOST:PORT` (extra accepted `Host` header, e.g. a remapped Docker port).
Environment equivalents: `AGENTDESK_BIND`, `AGENTDESK_PORT`, `AGENTDESK_ALLOW_HOSTS`,
`AGENTDESK_TOKEN` (fixed token, 32+ alphanumeric chars). On Windows the binary is
`target\release\agentdesk.exe`.

To install it on your PATH (`~/.cargo/bin`): `cargo install --path .`

### Docker

```bash
docker build -t agentdesk --build-arg UID=$(id -u) --build-arg GID=$(id -g) .
docker run --rm -it -p 127.0.0.1:47811:47811 \
  -v "$PWD":/workspace -v agentdesk-home:/home/agentdesk/.agentdesk agentdesk
```

Open the URL from the container log. The image contains agentdesk, git, ssh
and bash; agent CLIs are not included — extend the image (`FROM agentdesk`)
with your approved installers. Pin both base images by digest for audited
builds (see the comments in the `Dockerfile`). The build runs `cargo --offline`:
no crates are fetched.

The console prints a URL containing a one-time access token. Opening it sets an
`HttpOnly`/`SameSite=Strict` cookie; every other request needs that cookie. For an
app-like window without browser chrome, set **Settings → Browser command** to e.g.
`chrome --app=$URL` (or `msedge --app=$URL`).

## Features

- **Open folder**: switch to another project from the UI (click the project
  name, the folder icon in Explorer, or `Ctrl/⌘+O`) — folder browser plus
  recent projects; the switch happens in place, running terminals keep running.
- **Explorer** (lazy tree, git decorations, ignored files dimmed), quick open
  `Ctrl/⌘+P` with `file:line`, text search `Ctrl/⌘+Shift+F` (git grep).
- **Editor**: line numbers, go to line, save, detects files changed on disk by
  the agent (auto-reload when you have no edits). **Syntax colours** for TS/JS,
  C#, CSS/SCSS/LESS, HTML (with embedded script/style) and JSON, with brackets
  coloured by nesting depth (hand-written tokenizer, `web/js/highlight.js`).
- **Split editor**: split right (side by side) or down (stacked), up to 4
  editor groups with draggable dividers; each group has its own tabs. Splitting
  opens a second view of the current file (views of the same file stay in sync)
  or a second copy of a diff/commit/session view. Right-click a tab to split,
  move it to the next group or switch the layout. Shortcuts: `⌘/Ctrl+\` split
  right, `⌘/Ctrl+Shift+\` split down, `Alt+1..4` focus a group,
  `Alt+Shift+→` move the tab. The layout is remembered per project.
- **Vim-lite** (toggle in Settings → Editor): files open in INSERT; `Esc` →
  NORMAL: `dd`, `yy`, `y$`, `D`, `x`, `p`/`P`, `u`, `i a A I o O`, `h j k l 0 $ G`;
  `Shift+V` selects lines, `↑/↓` (or `j/k`) extend, then `d` or `y`.
- **Keyboard shortcuts** are configurable (Settings → Keyboard shortcuts, with a
  recorder). Defaults: go to file `⌘/Ctrl+P` or `Ctrl+,`, search `⌘/Ctrl+Shift+F`,
  open folder `⌘/Ctrl+O`, terminal `` Ctrl+` ``, new agent terminal `Ctrl+Shift+A`,
  save `⌘/Ctrl+S`, comment `⌘/Ctrl+Shift+M`, close tab `Alt+W`, sidebar `⌘/Ctrl+B`, split `⌘/Ctrl+\`.
- **Review mode**: click any line number (file or diff) to comment; select lines
  + `Ctrl/⌘+Shift+M` for a range. Comments live in the active **session**.
  - **Review / Re-review** launches the review agent with your comments. Re-review
    automatically adds the previous agent responses and the status of every
    earlier comment (rejected findings are marked "do not raise again").
  - The agent writes findings to `$RESPONSE_FILE`; they are imported live and
    appear inline as agent comments you **accept / reject / edit / reply** to.
  - **Fix** sends your open comments + accepted findings with the fix prompt.
  - Before launch you see (and can edit) the exact `$PROMPT`.
- **Compare & review branches/commits**: compare branch/commit **B** against
  **A** — "changes since they diverged" (`A...B`) or the full difference
  (`A..B`), or A against your working tree. The Compare view lists changed files
  with status, +/- counts and change bars, the commits in the range, and shows a
  side-by-side diff per file. Click line numbers to comment (they refer to B's
  version; the snippet is read from B with `git show`). **Review this
  comparison** sets it on the active session and runs Review; every review/fix
  prompt then contains a "What to review" block (`$COMPARE`, also
  `$COMPARE_FROM` / `$COMPARE_TO`) saying what is compared with what, the git
  command to see it and the changed files. Open it from Source control → ⋯ →
  Compare, branch/commit right-click menus, or the Review panel ("Change…").
- **Implementation mode**: popup for task details → implementation session →
  run; continue with extra instructions; review it afterwards.
- **Adapt / Improve**: analyses the last N sessions (default 10) and asks the
  agent for 10 steering improvements; pick which to apply to user or project steering.
- **Embedded terminals**: every agent/hook/git-push runs in a real PTY tab at the
  bottom; you can keep typing to the agent after the review. Plus plain shells.
- **Git**: status, stage/unstage/discard, diff (unified / side-by-side), commit,
  amend, commit & push, push / force-with-lease / force, pull, fetch, branches
  & full commit graph, checkout, create/delete branches, merge (ff / no-ff /
  ff-only / squash), rebase, **interactive rebase** (pick/reword/squash/fixup/
  drop/reorder), continue/skip/abort with conflict list, compare branches/commits.
- **Worktrees**: create, switch **in the same window** (explorer, editors, git and
  review follow the new root), remove.
- **Hooks**: commands at `pre/post-commit`, `pre/post-push`, `pre/post-review`,
  `pre/post-fix`, `pre/post-implement`, `pre-adapt`, `pre-merge`, `pre-rebase`.
  Blocking pre-hooks must exit 0 (you may override). A hook with a prompt gets
  `$PROMPT`, so a hook can be `kiro-cli chat $PROMPT` or `npm test`.
- **Named prompts** and **steering**, per user and per project, edited in the
  left side panel (compass icon). A prompt named `security` is injected with
  `$SECURITY_PROMPT` in commands, hooks or other prompts. The templates used by
  the buttons are the prompts `review`, `fix`, `implement`, `adapt` (built-in
  defaults; "Customize" overrides one). Steering is always appended to `$PROMPT`,
  optionally limited to contexts.
- **Agent terminal** (`+A` next to `+` in the terminal panel): starts your agent
  interactively in the current folder/worktree using *Agent terminal command*
  (e.g. `kiro-cli chat`), or the default agent command without `$PROMPT`.
- **History**: every session is tracked; automatic cleanup after N days.

## Configuration

| Scope | File |
|---|---|
| User | `~/.agentdesk/settings.json` (Windows: `%USERPROFILE%\.agentdesk\settings.json`) |
| Project | `<project>/.agentdesk/settings.json` (meant to be committed) |

Project overrides user for scalar values / prompt templates / commands; steering
and hooks from both scopes are combined; named prompts merge by name (project wins over user wins over built-in).
Old files with a `skills` list or a `prompts` object are converted automatically.
Everything is editable in the Settings tab (or as raw JSON).

```json
{
  "agentCommand": "kiro-cli chat $PROMPT",
  "commands": { "review": "claude $PROMPT", "fix": "", "implement": "", "adapt": "" },
  "agentTerminalCommand": "kiro-cli chat",
  "prompts": [
    { "name": "review", "description": "custom review template", "content": "…$COMMENTS…$HISTORY…$SECURITY_PROMPT…$RESPONSE_FILE…" },
    { "name": "security", "description": "OWASP checklist", "content": "…" }
  ],
  "steering": [{ "text": "Run the unit tests before finishing.", "contexts": ["fix", "implement"], "enabled": true }],
  "hooks": [{ "name": "tests", "event": "pre-commit", "command": "npm test", "prompt": "", "blocking": true }],
  "shortcuts": { "quickOpen": "Mod+P Ctrl+,", "review": "Alt+R" },
  "vimMode": true,
  "syntaxHighlight": true,
  "retentionDays": 30,
  "historyMaxChars": 12000,
  "adaptSessionCount": 10,
  "baseBranch": "",
  "shell": ["/bin/sh", "-c"],
  "interactiveShell": ["/bin/zsh", "-l"],
  "browserCommand": ""
}
```

### Variables

| Variable | Where | Meaning |
|---|---|---|
| `$PROMPT` | commands | Full prompt: the action's template + comments + history + **steering** |
| `$PROMPT_FILE` | commands | File containing `$PROMPT` (for very long prompts / Windows) |
| `$RESPONSE_FILE` | prompts, commands | Where the agent writes its JSON answer |
| `$<NAME>_PROMPT` | prompts, commands, hooks | A named prompt, e.g. `$SECURITY_PROMPT`, `$REVIEW_PROMPT` (expanded, without steering) |
| `$COMPARE`, `$COMPARE_FROM`, `$COMPARE_TO` | prompts, commands | What the session compares (block with git command + changed files), and its two sides |
| `$COMMENTS`, `$HISTORY`, `$DETAILS` | prompt templates | Comments for this action, previous rounds, implementation details |
| `$SESSIONS`, `$CURRENT_STEERING` | adapt prompt | Recent session summaries, current steering |
| `$PROJECT_DIR`, `$BRANCH`, `$BASE`, `$SESSION_ID`, `$SESSION_DIR`, `$CONTEXT` | everywhere | Context (also exported as `AD_*` env vars) |
| `$COMMIT_MESSAGE`, `$PUSH_MODE`, `$MERGE_REF`, `$ONTO` | matching hooks | Hook context |

**Quoting is automatic and injection-safe.** Commands are scanned with the
shell's quoting rules and each value is escaped for the context it lands in
(unquoted, `'…'` or `"…"`), so `kiro-cli chat $PROMPT`, `claude "$PROMPT"` and
`echo "review: $PROMPT"` all pass the prompt as literal text — even if it
contains `$(…)`, backticks or quotes (covered by a test that round-trips through
`/bin/sh`). On Windows the default shell is PowerShell and commands are passed
with `-EncodedCommand`. Unknown `$VARS` are left for the shell (e.g. `$HOME`).

### Response protocol

Default prompts ask the agent to write JSON to `$RESPONSE_FILE`:

```json
{"summary": "…", "comments": [{"file": "src/a.rs", "line": 42, "severity": "high", "text": "…"}]}
```

Adapt uses `{"suggestions": [{"text": "…", "contexts": ["review"], "replaces": "", "reason": "…"}]}`.
If no file is written, the cleaned terminal output is used as the response.

## Session history layout

```
<project>/.agentdesk/
  settings.json            project settings (commit this)
  .gitignore               ignores sessions/, state.json, tmp/
  state.json               active session
  sessions/<guid>/
    session.json           metadata, comments (+ status history, replies), rounds
    events.jsonl           append-only audit log of every action
    round-N.prompt.md      exact prompt sent (incl. steering)
    round-N.command.txt    exact command executed
    round-N.terminal.log   raw terminal output
    round-N.response.json  agent response
    hook-<event>-<ts>.log  hook output (when run within a session)
```

## Security model

- Listens on `127.0.0.1` by default (`--bind` exists for containers); random 192-bit token → `HttpOnly; SameSite=Strict` cookie.
- `Host` header must be `127.0.0.1:<port>`/`localhost:<port>` (blocks DNS rebinding).
- POSTs require a same-origin `Origin` and an `X-AgentDesk` header (blocks CSRF).
- Strict Content-Security-Policy (`script-src 'self'`); the UI never uses `innerHTML` with data.
- File API paths are validated and canonicalised to stay inside the active worktree.
- Git refs are validated (no option injection); remote ops run as `git` argv, not via a shell.

## Limitations / notes

- The Dockerfile has not been built yet in this environment (no Docker here).
- Tested end-to-end on macOS. The Windows build type-checks (`cargo check --target
  x86_64-pc-windows-msvc`) but has not been run yet; Linux uses the same Unix PTY
  code path with Linux constants and should be verified on a Linux box.
- Windows limits a command line to 32 767 characters; for long prompts use
  `$PROMPT_FILE` (the preview warns when the limit is near).
- The editor is intentionally simple (no syntax highlighting). The terminal
  emulator covers the xterm subset used by common TUIs (vim, pi, claude-style
  inline UIs, alternate screen, 256/true colour, bracketed paste, SGR mouse wheel).

## Development

```bash
cargo test     # JSON, quoting (incl. real-shell injection test), PTY, config merge
cargo clippy
cargo check --target x86_64-pc-windows-msvc
```

Source map: `src/` — `http.rs` (server), `json.rs`, `pty.rs` (Unix + ConPTY),
`term.rs` (terminal sessions + event hub), `git.rs`, `config.rs`, `store.rs`
(sessions), `prompt.rs` (prompt building), `app.rs` (orchestration), `api.rs`
(routes). `web/` — the UI (`js/term.js` emulator, `editor.js`, `diff.js`,
`git.js`, `review.js`, `settings.js`, `explorer.js`, `app.js`).
