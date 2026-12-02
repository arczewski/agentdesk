// Settings: defaults < user (~/.agentdesk/settings.json) < project (.agentdesk/settings.json).
using System.Text.Json.Nodes;

namespace AgentDesk;

public static class Config
{
    public const string DirName = ".agentdesk";

    public const string ReviewPrompt = """
You are an expert code reviewer working in the repository at $PROJECT_DIR (checked-out branch: $BRANCH).

$COMPARE

Review exactly these changes. Focus on correctness, security, error handling, performance, readability and test coverage.

$COMMENTS

$HISTORY

When you are done, write your findings as JSON to this file (create or overwrite it):
$RESPONSE_FILE

Use exactly this format:
{"summary": "<short overall assessment>", "comments": [{"file": "<path relative to the repository root>", "line": <line number in the current version>, "endLine": <optional last line of the range>, "severity": "high|medium|low", "text": "🤖 <finding and suggested fix>\n\n-------------------\n🤖 AI Reviewed"}]}

Write one entry per finding, anchored to the most relevant line (use endLine for a range). Each entry appears as a comment on that file and line for the human to accept or reject.

Every comment "text" must have exactly this layout (newlines written as \n inside the JSON string):
- it starts with the robot emoji 🤖 and a space, followed by the finding and the suggested fix;
- then an empty line and a line of dashes: -------------------
- and as the last line: 🤖 AI Reviewed

Do not modify any source files during a review.
""";

    public const string FixPrompt = """
You are a senior engineer addressing code review feedback in the repository at $PROJECT_DIR (branch: $BRANCH).

Address every review comment below. Make the minimal, correct change for each one, keep the style of the surrounding code and run the relevant build/tests if available. If you disagree with a comment, do not change the code for it and explain why.

$COMMENTS

$HISTORY

When you are done, write a JSON summary to this file (create or overwrite it):
$RESPONSE_FILE

Format:
{"summary": "<what you changed and how you verified it>", "comments": [{"id": "<id of the review comment you are answering>", "status": "fixed|declined", "text": "<how it was addressed, or why not>"}, {"file": "<path relative to the repository root>", "line": <line>, "endLine": <optional>, "severity": "high|medium|low", "text": "<a new note for the reviewer: something to double-check, a follow-up, a risk>"}]}

Answer every review comment above with one entry carrying its id; it is shown as your reply on that comment. Add entries with file/line only for new things the reviewer should look at.
""";

    public const string ImplementPrompt = """
You are a senior engineer implementing a change in the repository at $PROJECT_DIR (branch: $BRANCH).

## Task
$DETAILS

$COMMENTS

$HISTORY

Follow the existing conventions of the codebase, keep the change focused, add or update tests, and verify that the project builds.

When you are done, write a JSON summary to this file (create or overwrite it):
$RESPONSE_FILE

Format:
{"summary": "<what you implemented, files touched, how you verified it, open questions>", "comments": [{"file": "<path relative to the repository root>", "line": <line>, "endLine": <optional>, "severity": "high|medium|low", "text": "<note for the reviewer: a decision, trade-off, TODO or area that needs careful review>"}]}

The comments are optional; each one appears on that file and line for the human reviewer. Use them for places worth a closer look, not to narrate every change.
""";

    public const string AdaptPrompt = """
You help improve the "steering" rules that are appended to every prompt given to coding agents in this project (review, fix and implementation runs).

Below is the history of the most recent sessions: what was asked, the comments the human reviewer wrote, which agent findings the human accepted or rejected, and the agents' own summaries. After that comes the current steering list.

$SESSIONS

## Current steering
$CURRENT_STEERING

Look for recurring problems: findings the human repeatedly rejected (noise), issues the human had to point out that the agent missed, misunderstood conventions, missing verification steps. Propose exactly 10 concrete improvements. Each is either a new steering entry or a rewrite of an existing one. Every entry must be a short, actionable, imperative instruction that would have prevented a real problem seen in the sessions.

Write them as JSON to this file (create or overwrite it):
$RESPONSE_FILE

Format:
{"suggestions": [{"text": "<steering entry>", "contexts": ["review", "fix", "implement"], "replaces": "<id of the existing entry it rewrites, or empty>", "reason": "<evidence from the sessions>"}]}

Do not modify any other files.
""";

    static JsonObject P(string name, string desc, string content) =>
        new() { ["name"] = name, ["description"] = desc, ["content"] = content, ["scope"] = "default" };

    public static JsonObject Defaults()
    {
        JsonArray shell, ishell;
        if (OperatingSystem.IsWindows())
        {
            shell = J.StrArr(["powershell.exe", "-NoLogo", "-NoProfile", "-Command"]);
            ishell = J.StrArr(["powershell.exe", "-NoLogo"]);
        }
        else
        {
            var login = Environment.GetEnvironmentVariable("SHELL") is { Length: > 0 } sh ? sh : "/bin/sh";
            shell = J.StrArr(["/bin/sh", "-c"]);
            ishell = J.StrArr([login, "-l"]);
        }
        return new JsonObject
        {
            ["agentCommand"] = "claude $PROMPT",
            ["commands"] = new JsonObject { ["review"] = "", ["fix"] = "", ["implement"] = "", ["adapt"] = "" },
            ["agentTerminalCommand"] = "",
            ["prompts"] = new JsonArray(
                P("review", "Template for Review / Re-review", ReviewPrompt),
                P("fix", "Template for Fix", FixPrompt),
                P("implement", "Template for Implement", ImplementPrompt),
                P("adapt", "Template for Adapt / improve steering", AdaptPrompt)),
            ["steering"] = new JsonArray(),
            ["hooks"] = new JsonArray(),
            ["shell"] = shell,
            ["interactiveShell"] = ishell,
            ["retentionDays"] = 30,
            ["historyMaxChars"] = 12000,
            ["adaptSessionCount"] = 10,
            ["baseBranch"] = "",
            ["browserCommand"] = "",
            ["editorFontSize"] = 13,
            ["theme"] = "dark",
            ["vimMode"] = true,
            ["syntaxHighlight"] = true,
            // Merge requests: "off", "glab" (GitLab via the glab CLI) or "forgejo" (Forgejo REST API).
            ["forgeCli"] = "off",
            ["forgeRemote"] = "",
            // Space-separated key combos per action; "Mod" = Cmd on macOS, Ctrl elsewhere; "none" disables.
            ["shortcuts"] = new JsonObject
            {
                ["quickOpen"] = "Mod+P Ctrl+,",
                ["searchText"] = "Mod+Shift+F",
                ["openFolder"] = "Mod+O",
                ["toggleTerminal"] = "Ctrl+`",
                ["newTerminal"] = "Ctrl+Shift+`",
                ["newAgentTerminal"] = "Ctrl+Shift+A",
                ["save"] = "Mod+S",
                ["gotoLine"] = "Mod+G",
                ["commentLine"] = "Mod+Shift+M",
                ["prevChange"] = "F8",
                ["nextChange"] = "F9",
                ["closeTab"] = "Alt+W",
                ["splitRight"] = "Mod+\\",
                ["splitDown"] = "Mod+Shift+\\",
                ["closeGroup"] = "",
                ["moveTabToNextGroup"] = "Alt+Shift+ArrowRight",
                ["focusGroup1"] = "Alt+1",
                ["focusGroup2"] = "Alt+2",
                ["focusGroup3"] = "Alt+3",
                ["focusGroup4"] = "Alt+4",
                ["toggleSidebar"] = "Mod+B",
                ["settings"] = "Mod+Shift+,",
                ["review"] = "",
                ["fix"] = "",
                ["implement"] = "",
            },
        };
    }

    public static JsonObject Load(string path)
    {
        if (!File.Exists(path)) return new JsonObject();
        if (J.Parse(File.ReadAllText(path)) is JsonObject o) return o;
        Console.Error.WriteLine($"warning: ignoring invalid settings file {path}");
        return new JsonObject();
    }

    public static JsonNode? LoadAny(string path) => File.Exists(path) ? J.Parse(File.ReadAllText(path)) : null;

    public static void Save(string path, JsonNode v)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        Util.WriteAtomic(path, v.DumpPretty());
    }

    static List<JsonNode> Tag(JsonNode? list, string scope) =>
        list.Items().OfType<JsonObject>().Select(x => { var c = (JsonObject)x.DeepClone(); c["scope"] = scope; return (JsonNode)c; }).ToList();

    /// Prompt names: letters, digits and underscores (dashes/spaces/dots become underscores).
    public static string SanitizeName(string s) =>
        new(s.Trim().Select(c => char.IsAsciiLetterOrDigit(c) || c == '_' ? c : c is '-' or ' ' or '.' ? '_' : '\0').Where(c => c != '\0').ToArray());

    /// Variable that injects a named prompt: "security" -> "SECURITY_PROMPT".
    public static string PromptVar(string name) => SanitizeName(name).ToUpperInvariant() + "_PROMPT";

    /// Legacy layouts (prompts as an object of templates, "skills" list) → prompts = [{name, description, content}].
    public static JsonObject Normalize(JsonNode? layer)
    {
        if (layer is not JsonObject src) return new JsonObject();
        var output = (JsonObject)src.DeepClone();
        bool had = src["prompts"] is not null || src["skills"] is not null;
        var prompts = new List<JsonNode>();
        if (src["prompts"] is JsonArray a) prompts.AddRange(a.OfType<JsonObject>().Select(x => x.DeepClone()));
        else if (src["prompts"] is JsonObject po)
            foreach (var (k, v) in po)
                if (!v.IsEmpty()) prompts.Add(new JsonObject { ["name"] = k, ["description"] = "", ["content"] = v.S() });
        foreach (var sk in src["skills"].Items())
        {
            var name = SanitizeName(sk.S("name"));
            if (name.Length == 0 || prompts.Any(p => string.Equals(p.S("name"), name, StringComparison.OrdinalIgnoreCase))) continue;
            prompts.Add(new JsonObject { ["name"] = name, ["description"] = sk.S("description"), ["content"] = sk.S("content") });
        }
        output.Remove("skills");
        if (had) output["prompts"] = new JsonArray(prompts.ToArray());
        return output;
    }

    /// Effective settings: steering/hooks concatenate; prompts merge by name (default < user < project);
    /// command/shortcut maps override per key when non-empty; scalars override when set.
    public static JsonObject Merge(JsonNode? user, JsonNode? project)
    {
        var output = Defaults();
        var steering = new List<JsonNode>();
        var hooks = new List<JsonNode>();
        var prompts = output["prompts"].Items().Select(p => p!.DeepClone()).ToList();
        foreach (var (layer, scope) in new[] { (Normalize(user), "user"), (Normalize(project), "project") })
        {
            foreach (var (k, v) in layer)
            {
                switch (k)
                {
                    case "steering": steering.AddRange(Tag(v, scope)); break;
                    case "hooks": hooks.AddRange(Tag(v, scope)); break;
                    case "prompts":
                        foreach (var p in Tag(v, scope))
                        {
                            var name = SanitizeName(p.S("name"));
                            if (name.Length == 0) continue;
                            prompts.RemoveAll(x => string.Equals(x.S("name"), name, StringComparison.OrdinalIgnoreCase));
                            prompts.Add(p);
                        }
                        break;
                    case "commands":
                    case "shortcuts":
                        var target = output.Obj(k);
                        foreach (var (pk, pv) in v.Entries())
                            if (!pv.IsEmpty()) target[pk] = pv!.DeepClone();
                        break;
                    default:
                        if (!v.IsEmpty() || v.IsScalarValue()) output[k] = v?.DeepClone();
                        break;
                }
            }
        }
        output["steering"] = new JsonArray(steering.ToArray());
        output["hooks"] = new JsonArray(hooks.ToArray());
        output["prompts"] = new JsonArray(prompts.ToArray());
        return output;
    }

    public static string? PromptContent(JsonNode settings, string name) =>
        settings["prompts"].Items().FirstOrDefault(p => string.Equals(p.S("name"), name, StringComparison.OrdinalIgnoreCase)) is { } p ? p.S("content") : null;

    /// Command template for a context (review/fix/implement/adapt), falling back to agentCommand.
    public static string CommandFor(JsonNode settings, string context)
    {
        var c = settings["commands"].S(context);
        return string.IsNullOrWhiteSpace(c) ? settings.S("agentCommand") : c;
    }
}
