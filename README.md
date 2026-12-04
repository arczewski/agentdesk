# agentdesk

A review-first workbench for agent-driven development. Open it on a project
folder, prompt agents (claude, kiro-cli, pi, …), review what they did, leave
line comments, send them back for a fix or a re-review — and keep the full
history so the steering rules can be improved over time.

## Why this stack

| Requirement | Choice |
|---|---|
| Minimal supply chain | **C# / .NET 10 with zero NuGet packages** — only the base class library and the ASP.NET Core shared framework (Kestrel) that ship with .NET. UI is vanilla HTML/CSS/JS with **no npm packages, no CDN**, embedded in the binary. |
| Cross-platform GUI | The app serves the UI on `127.0.0.1` and opens your browser. Native GUI toolkits would add large dependency trees. |
| Embedded agent terminal | Real pseudo-terminals via P/Invoke: `posix_openpt` + a self-relaunched helper (`--pty-child`) that does `setsid`/controlling tty/`exec` on macOS/Linux (forking inside the .NET runtime is unsafe), **ConPTY** on Windows 10 1809+. A from-scratch xterm-compatible emulator renders it (`web/js/term.js`, no xterm.js). |
| Auditability | ~3.9k lines of C# + ~5k lines of JS/CSS, all in this repo. Icons are hand-drawn inline SVG (`web/js/icons.js`). |

## Build & run

Requires the .NET 10 SDK. No packages are downloaded: the build succeeds with an
empty package source (`dotnet publish --source <empty dir>`).

```bash
dotnet build -c Release
```

```bash
./bin/Release/net10.0/agentdesk /path/to/project
```

Distributable builds:

```bash
# framework-dependent (needs the .NET 10 runtime on the target), any OS
dotnet publish -c Release -o out
```

```bash
# self-contained single file per OS (no runtime needed on the target);
# this downloads Microsoft's runtime packs for the target RID from your NuGet feed
dotnet publish -c Release -r win-x64 --self-contained -p:PublishSingleFile=true -o out/win-x64
```

Options: `--port N` (default: random free port), `--no-open` (just print the URL),
`--bind ADDR` (default `127.0.0.1`; use `0.0.0.0` only inside a container),
`--allow-host HOST:PORT` (extra accepted `Host` header, e.g. a remapped Docker port),
`--self-test` (run the built-in tests). Environment equivalents: `AGENTDESK_BIND`,
`AGENTDESK_PORT`, `AGENTDESK_ALLOW_HOSTS`, `AGENTDESK_TOKEN` (fixed token, 32+
alphanumeric chars).

### Docker

```bash
docker build -t agentdesk --build-arg UID=$(id -u) --build-arg GID=$(id -g) .
docker run --rm -it -p 127.0.0.1:47811:47811 \
  -v "$PWD":/workspace -v agentdesk-home:/home/agentdesk/.agentdesk agentdesk
```

Open the URL from the container log. The image contains agentdesk, git, ssh
and bash on Microsoft's ASP.NET runtime image; agent CLIs are not included —
extend the image (`FROM agentdesk`) with your approved installers. Pin both base
images by digest for audited builds (see the comments in the `Dockerfile`). The
image build also runs `--self-test`.

The console prints a URL containing a one-time access token. Opening it sets an
`HttpOnly`/`SameSite=Strict` cookie; every other request needs that cookie. For an
app-like window without browser chrome, set **Settings → Browser command** to e.g.
`chrome --app=$URL` (or `msedge --app=$URL`).

## Features

- **Several projects at once**: one agentdesk server keeps many projects open, each
  in its own browser tab (`/?p=<id>`). The project strip in the top bar shows them
  (a green dot while an agent runs); click one to bring its tab forward, **+** (or
  `Ctrl/⌘+O`, or the folder icon in Explorer) opens another folder as a project,
  and **×** closes one (stopping its terminals). Each project has its own
  sessions, terminals and worktree; open projects are reopened after a restart.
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
    earlier comment (rejected findings are marked "do not raise again"). It also
    asks the agent to re-check your notes and the code changed since, and to
    reopen an earlier comment whose problem is still there (shown as a
    "reopened" reply on that comment).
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
  Changed files show as a flat list with full paths or grouped in folders
  (the switch next to the list; folders fold, and next/previous file follows the tree).
- **Task requirements**: before a session's first review you are asked what the
  changes should do (ticket text, acceptance criteria; prefilled from the merge
  request description when one is linked). The agent checks the changes against
  them in every round; edit them with **Requirements** in the Review panel, or Skip.
- **Review in a worktree**: *New review session* has a **Work branch** field and,
  with a merge request host set, **Pick merge request…**. Picking one fetches its
  target and source (a fork's source through the MR head ref, as branch `mr-N`),
  uses `<remote>/<target>` as the base and links the session to it. A branch other
  than the checked-out one opens in its own worktree in `<repo>.reviews/` (or the
  worktree that already has it), so your checkout and its uncommitted changes stay
  untouched. Closing the session offers to remove that worktree (the branch is kept;
  uncommitted changes there are shown before anything is deleted).
- **Merge requests**: link a review session to a merge request of the project
  (*Link merge request…* lists the open ones; the one from the checked-out branch
  comes first) and post comments to it: **Push accepted** posts every accepted
  finding not posted yet, **Push to !N** on a comment posts that one. Comments go
  on their file and line when the line is part of the MR diff, otherwise as a
  general comment naming `file:line`. Choose the host in Settings → Merge requests
  (user or project scope): **GitLab** uses the `glab` CLI and its login
  (`glab auth login`); **Forgejo** uses its REST API with `FORGEJO_TOKEN` (or
  `BERG_TOKEN`) from the environment, else the HTTPS credentials git has stored for
  the host. The host and project come from the review folder's `origin` remote (or
  the remote set in `forgeRemote`). berg is not supported: it is archived and
  cannot post comments non-interactively.
- **Navigation**: ↑/↓ in a file or diff toolbar move between comments in that
  file; ‹ / › on a comment go to the previous / next open comment of the session
  in any file. **F8 / F9** jump to the previous / next block of changes in a diff;
  in the compare view they continue into the previous / next file. (On a Mac
  keyboard press fn+F8 / fn+F9, unless F-keys are set to standard function keys.)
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
  "forgeCli": "off",
  "forgeRemote": "",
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
| `$COMMENTS`, `$HISTORY`, `$DETAILS` | prompt templates | Comments for this action; earlier comments with their status and your replies (e.g. why a finding was rejected — not the agents' earlier output); implementation details |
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

Each comment becomes a comment on that file/line ("needs triage") — in Review, Fix and Implement rounds
(`endLine` optional for ranges). In Fix rounds the agent answers the comments it was given by id
(`{"id": "<comment id>", "status": "fixed|declined", "text": "…"}`); those show as agent replies.
Comment ids are listed in `$COMMENTS`.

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
- **Project settings need approval.** `.agentdesk/settings.json` comes with the repository and can set
  the agent command, hooks, shells and browser command, i.e. run code as you. It is ignored until you
  approve it in the UI, which shows the commands it sets and the full file. The approval is the
  file's SHA-256, stored per project in `~/.agentdesk/trusted-projects.json`. Any change from
  outside the app (pull, checkout, someone else's edit) is ignored again until re-approved. Saves you
  make in the UI keep the approval. Saving project settings is refused while the file on disk is
  unapproved, and approval can be revoked in Settings → Project.
- Merge requests: `glab` is run as an argv (no shell). Forgejo credentials are sent only to the host
  of the review folder's git remote, the same host git itself authenticates to.
- Substituted values are quoted for the shell they land in (POSIX, PowerShell, cmd). On PowerShell
  they are also escaped for the native program's argv parser (PowerShell 5.1 does not escape `"`).

## Limitations / notes

- Tested end-to-end on macOS (Apple Silicon). Linux uses the same Unix PTY code
  with Linux constants and should be verified with `--self-test` on a Linux box;
  the Windows ConPTY path compiles but has not been run yet.
- The Dockerfile has not been built yet in this environment (no Docker here).
- Windows limits a command line to 32 767 characters; for long prompts use
  `$PROMPT_FILE` (the preview warns when the limit is near).
- The terminal emulator covers the xterm subset used by common TUIs (vim, pi,
  claude-style inline UIs, alternate screen, 256/true colour, bracketed paste,
  SGR mouse wheel).

## Development

```bash
dotnet build -c Release
./bin/Release/net10.0/agentdesk --self-test   # quoting (incl. real-shell injection test), settings merge, prompts, PTY
```

Source map: `src/` — `Program.cs` (CLI, Kestrel host, helper modes), `Api.cs`
(routes + auth), `App.cs` (orchestration), `Pty.cs` (Unix PTY + ConPTY),
`Terms.cs` (terminal sessions + event hub), `Git.cs`, `Config.cs`, `Store.cs`
(sessions), `Prompt.cs` (prompt building), `Util.cs` (quoting, expansion),
`Json.cs`, `Assets.cs`, `SelfTest.cs`. `web/` — the UI (`js/term.js` emulator,
`editor.js`, `diff.js`, `compare.js`, `git.js`, `review.js`, `settings.js`,
`steering.js`, `explorer.js`, `app.js`).
