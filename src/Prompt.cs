// Building $PROMPT: templates + comments + history + named prompts + steering + comparison.
using System.Text;
using System.Text.Json.Nodes;

namespace AgentDesk;

public static class Prompt
{
    static string? Lookup(string name, IReadOnlyDictionary<string, string> vars, JsonNode settings, int depth)
    {
        if (vars.TryGetValue(name, out var v)) return v;
        // $<NAME>_PROMPT injects a named prompt (itself expanded, max 4 levels deep)
        if (name.Length > "_PROMPT".Length && name.EndsWith("_PROMPT", StringComparison.Ordinal))
            foreach (var p in settings["prompts"].Items())
                if (Config.PromptVar(p.S("name")) == name)
                {
                    var content = p.S("content");
                    return depth >= 4 ? content : Util.ExpandVars(content, n => Lookup(n, vars, settings, depth + 1), null);
                }
        return null;
    }

    /// Plain text expansion for prompt templates.
    public static string Expand(string template, IReadOnlyDictionary<string, string> vars, JsonNode settings) =>
        Util.ExpandVars(template, n => Lookup(n, vars, settings, 0), null);

    /// Shell-quoted expansion for command templates.
    public static string ExpandCommand(string template, IReadOnlyDictionary<string, string> vars, JsonNode settings, QuoteStyle style) =>
        Util.ExpandVars(template, n => Lookup(n, vars, settings, 0), style);

    public static List<string> SteeringFor(JsonNode settings, string context) =>
        settings["steering"].Items()
            .Where(s => s.B("enabled", true))
            .Where(s => { var ctx = s.G("contexts").Items().ToList(); return ctx.Count == 0 || ctx.Any(c => c.S() == context); })
            .Select(s => s.S("text").Trim())
            .Where(t => t.Length > 0)
            .ToList();

    /// Steering is always appended at the end of $PROMPT.
    public static string WithSteering(string prompt, JsonNode settings, string context)
    {
        var st = SteeringFor(settings, context);
        var p = new StringBuilder(CollapseBlank(prompt.TrimEnd()));
        if (st.Count > 0)
        {
            p.Append("\n\n## Steering (always follow these project rules)\n");
            foreach (var s in st) p.Append("- ").Append(s.Replace("\n", "\n  ")).Append('\n');
        }
        return p.ToString();
    }

    static string CollapseBlank(string s)
    {
        var sb = new StringBuilder();
        int blanks = 0;
        foreach (var l in s.Split('\n'))
        {
            if (l.Trim().Length == 0) { if (++blanks > 1) continue; }
            else blanks = 0;
            sb.Append(l).Append('\n');
        }
        return sb.ToString().TrimEnd();
    }

    /// Lines like Rust's str::lines(): handles \r\n and ignores one trailing newline.
    static string[] Lines(string text)
    {
        var a = text.Replace("\r\n", "\n").Split('\n');
        return a.Length > 0 && a[^1] == "" ? a[..^1] : a;
    }

    /// Numbered lines around line..end with a `>` marker, from file text.
    public static string SnippetFromText(string text, long line, long end)
    {
        end = Math.Max(end, line);
        var lines = Lines(text);
        long from = Math.Max(line - 3, 1), to = Math.Min(end + 2, lines.Length);
        var sb = new StringBuilder();
        for (long n = from; n <= to; n++)
        {
            var mark = n >= line && n <= end ? ">" : " ";
            sb.Append(mark).Append(n.ToString().PadLeft(5)).Append(" | ").Append(lines[n - 1]).Append('\n');
        }
        return sb.ToString();
    }

    static string Snippet(string root, JsonNode c)
    {
        var stored = c.S("snippet");
        // comments on old lines or on another ref (compare views) keep the snippet captured when added
        if (c.S("side") == "old" || c.S("ref").Length > 0) return stored;
        var line = c.L("line");
        if (line <= 0) return stored;
        var p = Path.Combine(root, c.S("file"));
        if (!File.Exists(p)) return stored;
        try { return SnippetFromText(File.ReadAllText(p), line, Math.Max(c.L("endLine"), line)); }
        catch { return stored; }
    }

    public static string Loc(JsonNode c)
    {
        var s = new StringBuilder(c.S("file"));
        var l = c.L("line");
        if (l > 0)
        {
            s.Append(':').Append(l);
            var e = c.L("endLine");
            if (e > l) s.Append('-').Append(e);
        }
        var r = c.S("ref");
        if (c.S("side") == "old") s.Append($" (line in the {(r.Length == 0 ? "base/old" : "base")} version)");
        else if (r.Length > 0) s.Append(" @ ").Append(r);
        return s.ToString();
    }

    /// The comparison a review session looks at: (from, to, dots); empty `to` = working tree.
    public static (string From, string To, int Dots) CompareSpec(JsonNode session, string defaultBase)
    {
        var c = session["compare"];
        var from = c.S("from").Length > 0 ? c.S("from") : session.S("base").Length > 0 ? session.S("base") : defaultBase;
        return (from, c.S("to"), c.L("dots") == 2 ? 2 : 3);
    }

    public static string CompareLabel(string from, string to, int dots) =>
        to.Length == 0 ? $"{from}{(dots == 2 ? ".." : "...")}working tree" : $"{from}{(dots == 2 ? ".." : "...")}{to}";

    /// "## What to review" block injected into review/fix prompts ($COMPARE).
    public static string CompareText(JsonNode cmp, string branch)
    {
        string from = cmp.S("from"), to = cmp.S("to");
        int dots = cmp.L("dots") == 2 ? 2 : 3;
        var s = new StringBuilder("## What to review\n");
        if (to.Length == 0)
        {
            var mb = cmp.S("mergeBase");
            if (dots == 3 && mb.Length > 0)
            {
                s.Append($"Review the changes made on `{branch}` since it diverged from `{from}` (merge base {mb}), including uncommitted and untracked work in the working tree. ");
                s.Append($"Changes that landed on `{from}` after that point are not part of this review.\n");
                s.Append($"See it with `git diff {mb}` (plus `git status` for untracked files; `git diff {from}...HEAD` shows only the committed part).\n");
            }
            else
            {
                s.Append($"Compare `{from}` with the working tree of `{branch}`: everything that differs between the current tip of `{from}` and the files on disk, including uncommitted and untracked work.\n");
                s.Append($"See it with `git diff {from}` (plus `git status` for untracked files).\n");
            }
        }
        else
        {
            var range = $"{from}{(dots == 2 ? ".." : "...")}{to}";
            var what = dots == 2
                ? $"the full difference between `{from}` and `{to}`"
                : $"the changes made on `{to}` since it diverged from `{from}` (merge base {cmp.S("mergeBase")})";
            s.Append($"Compare `{to}` against `{from}`: {what}.\nSee it with `git diff {range}` (add `--stat` for an overview).\n");
            s.Append(to == branch
                ? $"`{to}` is the checked-out branch, so the files on disk show its version (plus any uncommitted edits).\n"
                : $"The working tree is checked out on `{branch}`, not `{to}`: read `{to}`'s files with `git show {to}:<path>` and do not switch branches.\n");
        }
        var files = cmp["files"].Items().ToList();
        if (files.Count > 0)
        {
            s.Append($"\nChanged files ({files.Count}, +{cmp.L("add")} −{cmp.L("del")}):\n");
            foreach (var f in files.Take(300))
            {
                var st = f.S("status") == "?" ? "A" : f.S("status");
                var counts = f.L("add") < 0 ? " (binary)" : $" (+{f.L("add")} −{f.L("del")})";
                s.Append(f.S("orig").Length == 0 ? $"{st}  {f.S("path")}{counts}\n" : $"{st}  {f.S("orig")} → {f.S("path")}{counts}\n");
            }
            if (files.Count > 300) s.Append($"… and {files.Count - 300} more\n");
        }
        else s.Append("\n(no changed files)\n");
        var shown = to.Length == 0 ? "working tree" : $"`{to}`";
        s.Append($"\nLine numbers in the review comments refer to the {shown} version of each file unless marked as base/old lines.\n");
        return s.ToString();
    }

    /// Comments that go into this action's prompt.
    public static List<JsonNode> SelectComments(JsonNode session, string action) =>
        session["comments"].Items().Where(c =>
        {
            var author = c.S("author");
            var st = c.S("status");
            return action == "fix"
                ? (author == "user" && st == "open") || (author == "agent" && st == "accepted")
                : author == "user" && st == "open";
        }).Select(c => c!).ToList();

    public static string FormatComments(string root, List<JsonNode> comments, string action)
    {
        if (comments.Count == 0) return "";
        var title = action switch
        {
            "fix" => "Review comments to address",
            "review" => "Comments from the human reviewer (verify each one, explain and extend where relevant)",
            _ => "Comments from the human reviewer",
        };
        var s = new StringBuilder($"## {title} ({comments.Count})\n");
        for (int i = 0; i < comments.Count; i++)
        {
            var c = comments[i];
            var who = c.S("author") == "agent" ? "agent finding accepted by the human" : "human reviewer";
            s.Append($"\n### {i + 1}. {Loc(c)} [{who}] (id: {c.S("id")})\n");
            var sn = Snippet(root, c);
            if (sn.Trim().Length > 0)
            {
                s.Append("```\n").Append(sn);
                if (!sn.EndsWith('\n')) s.Append('\n');
                s.Append("```\n");
            }
            s.Append(c.S("text").Trim()).Append('\n');
            foreach (var r in c["replies"].Items())
                s.Append($"  ↳ {(r.S("author") == "user" ? "human" : r.S("author"))}{(r.S("status").Length > 0 ? $" ({r.S("status")})" : "")}: {r.S("text").Trim()}\n");
        }
        return s.ToString();
    }

    /// What the agent said in a round: response file summary, else cleaned terminal output.
    public static string RoundResponse(Store store, string sid, JsonNode round, int max)
    {
        var resp = round["response"];
        if (resp.S("summary").Length > 0)
        {
            var s = new StringBuilder(resp.S("summary"));
            foreach (var c in resp["comments"].Items()) s.Append($"\n- {Loc(c!)}: {c.S("text")}");
            return Util.Head(s.ToString(), max);
        }
        if (resp.S("text").Length > 0) return Util.Head(resp.S("text"), max);
        string log;
        try { log = store.ReadFile(sid, round.S("logFile")) ?? ""; } catch { log = ""; }
        if (log.Length == 0) return "(no response recorded)";
        return "(terminal output, cleaned)\n" + Util.Tail(Util.CleanTerminalText(log), max);
    }

    /// $HISTORY: earlier comments and findings of this session with their status and replies — not the agents'
    /// earlier output (a follow-up round re-reads the code; the triage outcome is what it needs). `exclude`: ids already in $COMMENTS.
    public static string FormatHistory(JsonNode session, int max, ISet<string>? exclude = null)
    {
        var prev = session["comments"].Items()
            .Where(c => !(exclude?.Contains(c.S("id")) ?? false) && (c.S("status") != "open" || c.S("author") == "agent"))
            .ToList();
        if (prev.Count == 0) return "";
        static string Indent(string t) => t.Trim().Replace("\r\n", "\n").Replace("\n", "\n    ");
        var s = new StringBuilder("## Earlier comments in this session and how the human triaged them\n");
        foreach (var c in prev)
        {
            var st = c.S("status");
            var reasoned = c["replies"].Items().Any(r => r.S("author") == "user");
            var note = (c.S("author"), st) switch
            {
                ("agent", "rejected") => reasoned
                    ? " — REJECTED by the human (reason in the reply below): do not raise this again unless there is new evidence"
                    : " — REJECTED by the human: do not raise this again unless there is new evidence",
                ("agent", "accepted") => " — accepted by the human",
                ("agent", "pending") => " — not yet triaged by the human",
                (_, "resolved") => " — resolved",
                _ => "",
            };
            s.Append($"- [{c.S("author")} / {st}] {Loc(c!)} (id: {c.S("id")}){note}\n    {Indent(c.S("text"))}\n");
            foreach (var r in c["replies"].Items())
            {
                var who = r.S("author") == "user" ? "human" : r.S("author");
                var rs = r.S("status").Length > 0 ? $" ({r.S("status")})" : "";
                s.Append($"    ↳ {who}{rs}: {Indent(r.S("text"))}\n");
            }
        }
        return Util.Head(s.ToString(), max);
    }

    /// Text for $SESSIONS in the adapt prompt.
    public static string FormatSessions(Store store, List<JsonObject> sessions, int max)
    {
        if (sessions.Count == 0) return "(no previous sessions)";
        var per = Math.Max(max / sessions.Count, 1000);
        var output = new StringBuilder();
        foreach (var s in sessions)
        {
            var sid = s.S("id");
            var b = new StringBuilder($"\n## Session \"{s.S("title")}\" ({s.S("kind")}, created {s.S("created")}, id {sid})\n");
            if (s.S("details").Length > 0) b.Append($"Task: {s.S("details")}\n");
            var rounds = s["rounds"].Items().Select(r => r.S("action")).ToList();
            b.Append($"Rounds: {(rounds.Count == 0 ? "none" : string.Join(", ", rounds))}\n");
            var human = s["comments"].Items().Where(c => c.S("author") == "user").ToList();
            if (human.Count > 0)
            {
                b.Append("Human comments:\n");
                foreach (var c in human) b.Append($"- [{c.S("status")}] {Loc(c!)}: {c.S("text").Trim()}\n");
            }
            var agent = s["comments"].Items().Where(c => c.S("author") == "agent").ToList();
            if (agent.Count > 0)
            {
                b.Append("Agent findings and the human's verdict:\n");
                foreach (var c in agent) b.Append($"- [{c.S("status")}] {Loc(c!)}: {c.S("text").Trim()}\n");
            }
            foreach (var r in s["rounds"].Items())
                b.Append($"Agent summary (round {r.L("n")} {r.S("action")}): {RoundResponse(store, sid, r!, 1500)}\n");
            output.Append(Util.Head(b.ToString(), per));
        }
        return Util.Head(output.ToString(), max);
    }

    public static string FormatSteeringList(JsonNode settings)
    {
        var st = settings["steering"].Items().ToList();
        if (st.Count == 0) return "(empty)";
        return string.Join("\n", st.Select(s =>
        {
            var ctx = s.G("contexts").StrList();
            return $"- [id: {s.S("id")}] ({s.S("scope")}; contexts: {(ctx.Count == 0 ? "all" : string.Join(",", ctx))}{(s.B("enabled", true) ? "" : "; disabled")}) {s.S("text")}";
        }));
    }

    /// Tolerant parse of an agent response file (allows ```json fences / prose around).
    public static JsonObject ParseResponse(string text)
    {
        if (J.Parse(text.Trim()) is JsonObject o) return o;
        int a = text.IndexOf('{'), b = text.LastIndexOf('}');
        if (a >= 0 && a < b && J.Parse(text[a..(b + 1)]) is JsonObject o2) return o2;
        return new JsonObject { ["text"] = text.Trim() };
    }
}
