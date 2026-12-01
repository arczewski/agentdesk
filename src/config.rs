//! Settings: defaults < user (~/.agentdesk/settings.json) < project (.agentdesk/settings.json).

use crate::json::Json;
use crate::jobj;
use std::path::Path;

pub const DIR_NAME: &str = ".agentdesk";

pub const REVIEW_PROMPT: &str = r#"You are an expert code reviewer working in the repository at $PROJECT_DIR (branch: $BRANCH, base: $BASE).

Review the changes of this branch against the base (`git diff $BASE...HEAD`) together with any uncommitted work (`git status`, `git diff`, `git diff --cached`). Focus on correctness, security, error handling, performance, readability and test coverage.

$COMMENTS

$HISTORY

When you are done, write your findings as JSON to this file (create or overwrite it):
$RESPONSE_FILE

Use exactly this format:
{"summary": "<short overall assessment>", "comments": [{"file": "<path relative to the repository root>", "line": <line number in the current version>, "severity": "high|medium|low", "text": "<finding and suggested fix>"}]}

Do not modify any source files during a review."#;

pub const FIX_PROMPT: &str = r#"You are a senior engineer addressing code review feedback in the repository at $PROJECT_DIR (branch: $BRANCH).

Address every review comment below. Make the minimal, correct change for each one, keep the style of the surrounding code and run the relevant build/tests if available. If you disagree with a comment, do not change the code for it and explain why.

$COMMENTS

$HISTORY

When you are done, write a JSON summary to this file (create or overwrite it):
$RESPONSE_FILE

Format:
{"summary": "<what you changed and how you verified it>", "comments": [{"file": "<path>", "line": <line>, "text": "<how the comment was addressed, or why not>"}]}"#;

pub const IMPLEMENT_PROMPT: &str = r#"You are a senior engineer implementing a change in the repository at $PROJECT_DIR (branch: $BRANCH).

## Task
$DETAILS

$COMMENTS

$HISTORY

Follow the existing conventions of the codebase, keep the change focused, add or update tests, and verify that the project builds.

When you are done, write a JSON summary to this file (create or overwrite it):
$RESPONSE_FILE

Format:
{"summary": "<what you implemented, files touched, how you verified it, open questions>"}"#;

pub const ADAPT_PROMPT: &str = r#"You help improve the "steering" rules that are appended to every prompt given to coding agents in this project (review, fix and implementation runs).

Below is the history of the most recent sessions: what was asked, the comments the human reviewer wrote, which agent findings the human accepted or rejected, and the agents' own summaries. After that comes the current steering list.

$SESSIONS

## Current steering
$CURRENT_STEERING

Look for recurring problems: findings the human repeatedly rejected (noise), issues the human had to point out that the agent missed, misunderstood conventions, missing verification steps. Propose exactly 10 concrete improvements. Each is either a new steering entry or a rewrite of an existing one. Every entry must be a short, actionable, imperative instruction that would have prevented a real problem seen in the sessions.

Write them as JSON to this file (create or overwrite it):
$RESPONSE_FILE

Format:
{"suggestions": [{"text": "<steering entry>", "contexts": ["review", "fix", "implement"], "replaces": "<id of the existing entry it rewrites, or empty>", "reason": "<evidence from the sessions>"}]}

Do not modify any other files."#;

pub fn defaults() -> Json {
    let (shell, ishell): (Vec<Json>, Vec<Json>) = if cfg!(windows) {
        (
            vec!["powershell.exe".into(), "-NoLogo".into(), "-NoProfile".into(), "-Command".into()],
            vec!["powershell.exe".into(), "-NoLogo".into()],
        )
    } else {
        let login = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
        (vec!["/bin/sh".into(), "-c".into()], vec![login.into(), "-l".into()])
    };
    jobj! {
        "agentCommand" => "claude $PROMPT",
        "commands" => jobj!{"review" => "", "fix" => "", "implement" => "", "adapt" => ""},
        "agentTerminalCommand" => "",
        "prompts" => vec![
            jobj!{"name" => "review", "description" => "Template for Review / Re-review", "content" => REVIEW_PROMPT, "scope" => "default"},
            jobj!{"name" => "fix", "description" => "Template for Fix", "content" => FIX_PROMPT, "scope" => "default"},
            jobj!{"name" => "implement", "description" => "Template for Implement", "content" => IMPLEMENT_PROMPT, "scope" => "default"},
            jobj!{"name" => "adapt", "description" => "Template for Adapt / improve steering", "content" => ADAPT_PROMPT, "scope" => "default"},
        ],
        "steering" => Json::arr(),
        "hooks" => Json::arr(),
        "shell" => shell,
        "interactiveShell" => ishell,
        "retentionDays" => 30,
        "historyMaxChars" => 12000,
        "adaptSessionCount" => 10,
        "baseBranch" => "",
        "browserCommand" => "",
        "editorFontSize" => 13,
        "vimMode" => true,
        "syntaxHighlight" => true,
        // Space-separated key combos per action; "Mod" = Cmd on macOS, Ctrl elsewhere; "none" disables.
        "shortcuts" => jobj!{
            "quickOpen" => "Mod+P Ctrl+,",
            "searchText" => "Mod+Shift+F",
            "openFolder" => "Mod+O",
            "toggleTerminal" => "Ctrl+`",
            "newTerminal" => "Ctrl+Shift+`",
            "newAgentTerminal" => "Ctrl+Shift+A",
            "save" => "Mod+S",
            "gotoLine" => "Mod+G",
            "commentLine" => "Mod+Shift+M",
            "closeTab" => "Alt+W",
            "splitRight" => "Mod+\\",
            "splitDown" => "Mod+Shift+\\",
            "closeGroup" => "",
            "moveTabToNextGroup" => "Alt+Shift+ArrowRight",
            "focusGroup1" => "Alt+1",
            "focusGroup2" => "Alt+2",
            "focusGroup3" => "Alt+3",
            "focusGroup4" => "Alt+4",
            "toggleSidebar" => "Mod+B",
            "settings" => "Mod+Shift+,",
            "review" => "",
            "fix" => "",
            "implement" => "",
        },
    }
}

pub fn load(path: &Path) -> Json {
    match std::fs::read_to_string(path) {
        Ok(s) => match Json::parse(&s) {
            Ok(v) if v.is_obj() => v,
            _ => {
                eprintln!("warning: ignoring invalid settings file {}", path.display());
                Json::obj()
            }
        },
        Err(_) => Json::obj(),
    }
}

/// Load any JSON value (not only objects); Null when missing/invalid.
pub fn load_any(path: &Path) -> Json {
    std::fs::read_to_string(path).ok().and_then(|s| Json::parse(&s).ok()).unwrap_or(Json::Null)
}

pub fn save(path: &Path, v: &Json) -> Result<(), String> {
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    write_atomic(path, v.pretty().as_bytes())
}

pub fn write_atomic(path: &Path, data: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension(format!("tmp-{}", crate::util::short_id()));
    std::fs::write(&tmp, data).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })
}

fn tag(list: &Json, scope: &str) -> Vec<Json> {
    list.items()
        .iter()
        .filter(|x| x.is_obj())
        .map(|x| {
            let mut x = x.clone();
            x.set("scope", scope);
            x
        })
        .collect()
}

/// Prompt names: letters, digits and underscores (dashes/spaces become underscores).
pub fn sanitize_name(s: &str) -> String {
    s.trim()
        .chars()
        .filter_map(|c| match c {
            c if c.is_ascii_alphanumeric() || c == '_' => Some(c),
            '-' | ' ' | '.' => Some('_'),
            _ => None,
        })
        .collect()
}

/// Variable that injects a named prompt: "security" -> "SECURITY_PROMPT".
pub fn prompt_var(name: &str) -> String {
    format!("{}_PROMPT", sanitize_name(name).to_uppercase())
}

/// Convert legacy layouts (prompts as an object of templates, "skills" list)
/// into the current one: `prompts` = [{name, description, content}].
pub fn normalize(layer: &Json) -> Json {
    if !layer.is_obj() {
        return Json::obj();
    }
    let mut out = layer.clone();
    let had = !layer.get("prompts").is_null() || !layer.get("skills").is_null();
    let mut prompts: Vec<Json> = Vec::new();
    match layer.get("prompts") {
        Json::Arr(a) => prompts.extend(a.iter().filter(|x| x.is_obj()).cloned()),
        Json::Obj(o) => {
            for (k, v) in o {
                if !v.is_empty() {
                    prompts.push(crate::jobj! {"name" => k.as_str(), "description" => "", "content" => v.str()});
                }
            }
        }
        _ => {}
    }
    for sk in layer.get("skills").items() {
        let name = sanitize_name(sk.get("name").str());
        if name.is_empty() || prompts.iter().any(|p| p.get("name").str().eq_ignore_ascii_case(&name)) {
            continue;
        }
        prompts.push(crate::jobj! {"name" => name, "description" => sk.get("description").str(), "content" => sk.get("content").str()});
    }
    out.remove("skills");
    if had {
        out.set("prompts", prompts);
    }
    out
}

/// Effective settings: steering/hooks concatenate; prompts merge by name
/// (default < user < project); command maps override per key when non-empty;
/// scalars override when set.
pub fn merge(user: &Json, project: &Json) -> Json {
    let mut out = defaults();
    let mut steering = Vec::new();
    let mut hooks = Vec::new();
    let mut prompts: Vec<Json> = out.get("prompts").items().to_vec();
    for (layer, scope) in [(normalize(user), "user"), (normalize(project), "project")] {
        for (k, v) in layer.entries() {
            match k.as_str() {
                "steering" => steering.extend(tag(v, scope)),
                "hooks" => hooks.extend(tag(v, scope)),
                "prompts" => {
                    for p in tag(v, scope) {
                        let name = sanitize_name(p.get("name").str());
                        if name.is_empty() {
                            continue;
                        }
                        prompts.retain(|x| !x.get("name").str().eq_ignore_ascii_case(&name));
                        prompts.push(p);
                    }
                }
                "commands" | "shortcuts" => {
                    let target = out.entry(k, Json::obj());
                    for (pk, pv) in v.entries() {
                        if !pv.is_empty() {
                            target.set(pk, pv.clone());
                        }
                    }
                }
                _ => {
                    if !v.is_empty() || matches!(v, Json::Bool(_) | Json::Num(_)) {
                        out.set(k, v.clone());
                    }
                }
            }
        }
    }
    out.set("steering", steering);
    out.set("hooks", hooks);
    out.set("prompts", prompts);
    out
}

/// Content of a named prompt from merged settings.
pub fn prompt_content(settings: &Json, name: &str) -> Option<String> {
    settings
        .get("prompts")
        .items()
        .iter()
        .find(|p| p.get("name").str().eq_ignore_ascii_case(name))
        .map(|p| p.get("content").str().to_string())
}

/// Command template for a context (review/fix/implement/adapt), falling back to agentCommand.
pub fn command_for(settings: &Json, context: &str) -> String {
    let c = settings.get("commands").get(context).str();
    if !c.trim().is_empty() {
        c.to_string()
    } else {
        settings.get("agentCommand").str().to_string()
    }
}

pub fn str_list(v: &Json) -> Vec<String> {
    v.items().iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn merging() {
        // legacy layouts: prompts object + skills list
        let u = Json::parse(r#"{"agentCommand":"kiro-cli $PROMPT","steering":[{"text":"a"}],"skills":[{"name":"x-y","content":"u"}],"prompts":{"review":"R"}}"#).unwrap();
        let p = Json::parse(r#"{"agentCommand":"","steering":[{"text":"b"}],"prompts":[{"name":"X_Y","content":"p"},{"name":"fix","content":"F"}]}"#).unwrap();
        let m = merge(&u, &p);
        assert_eq!(m.get("agentCommand").str(), "kiro-cli $PROMPT");
        assert_eq!(m.get("steering").items().len(), 2);
        assert_eq!(m.get("steering").items()[1].get("scope").str(), "project");
        assert_eq!(prompt_content(&m, "x_y").unwrap(), "p");
        assert_eq!(prompt_content(&m, "review").unwrap(), "R");
        assert_eq!(prompt_content(&m, "fix").unwrap(), "F");
        assert!(prompt_content(&m, "implement").unwrap().contains("$DETAILS"));
        assert!(m.get("skills").is_null());
        assert_eq!(prompt_var("my-sec"), "MY_SEC_PROMPT");
        assert!(normalize(&Json::parse(r#"{"a":1}"#).unwrap()).get("prompts").is_null());
    }
}
