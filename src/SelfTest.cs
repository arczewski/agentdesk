// Built-in tests (`agentdesk --self-test`): no test framework needed, so no NuGet packages.
using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;

namespace AgentDesk;

public static class SelfTest
{
    static int _failed, _passed;

    static void Eq<T>(T actual, T expected, string what)
    {
        if (EqualityComparer<T>.Default.Equals(actual, expected)) { _passed++; return; }
        _failed++;
        Console.WriteLine($"FAIL {what}\n  expected: {expected}\n  actual:   {actual}");
    }

    static void True(bool cond, string what) => Eq(cond, true, what);

    public static int Run()
    {
        var tests = new (string Name, Action Body)[]
        {
            ("expand vars + quoting", Vars),
            ("shell round-trip (no injection)", ShellRoundTrip),
            ("powershell -> native argv round-trip", PsNativeRoundTrip),
            ("remove var", RemoveVar),
            ("clean terminal text", Clean),
            ("time format", Time),
            ("settings merge + legacy migration", Merge),
            ("prompt snippet", Snippet),
            ("prompt history: comments + replies only", History),
            ("merge request remotes", Remotes),
            ("agent comment paths", AgentPaths),
            ("pty echo + exit code", PtyEcho),
        };
        foreach (var (name, body) in tests)
        {
            int before = _failed;
            try { body(); }
            catch (Exception e) { _failed++; Console.WriteLine($"FAIL {name}: {e}"); }
            Console.WriteLine($"{(_failed == before ? "ok  " : "FAIL")} {name}");
        }
        Console.WriteLine($"\n{_passed} checks passed, {_failed} failed");
        return _failed == 0 ? 0 : 1;
    }

    static void Vars()
    {
        string? Lk(string n) => n switch { "PROMPT" => "it's \"x\" $(rm -rf ~) `id`", "SEC_PROMPT" => "S", _ => null };
        var p = QuoteStyle.Posix;
        Eq(Util.ExpandVars("run $PROMPT now", Lk, p), "run 'it'\\''s \"x\" $(rm -rf ~) `id`' now", "posix unquoted");
        Eq(Util.ExpandVars("run \"pre: $PROMPT\"", Lk, p), "run \"pre: it's \\\"x\\\" \\$(rm -rf ~) \\`id\\`\"", "posix inside double quotes");
        Eq(Util.ExpandVars("run 'a $PROMPT'", Lk, p), "run 'a it'\\''s \"x\" $(rm -rf ~) `id`'", "posix inside single quotes");
        Eq(Util.ExpandVars("a ${PROMPT}b $HOME $SEC_PROMPT-", Lk, null), "a it's \"x\" $(rm -rf ~) `id`b $HOME S-", "plain expansion");
        var ps = QuoteStyle.PowerShell;
        // PowerShell: values are also pre-escaped for the native program's argv parser (\" for quotes)
        Eq(Util.ExpandVars("x \"$PROMPT\"", Lk, ps), "x \"it's \\`\"x\\`\" `$(rm -rf ~) ``id``\"", "powershell double quotes");
        Eq(Util.ExpandVars("x $PROMPT", Lk, ps), "x 'it''s \\\"x\\\" $(rm -rf ~) `id`'", "powershell unquoted");
        Eq(Util.Quote("a'b\nc", ps), "'a''b\nc'", "powershell quote");
        Eq(Util.QuoteWinArg("a b\"c\\"), "\"a b\\\"c\\\\\"", "windows argv quoting");
    }

    static void ShellRoundTrip()
    {
        if (OperatingSystem.IsWindows()) return;
        const string nasty = "a'b\"c $(echo PWNED) `echo PWNED` \\ $HOME \n line2 ' \" end";
        string? Lk(string n) => n == "PROMPT" ? nasty : null;
        foreach (var (tpl, prefix) in new[] { ("printf %s $PROMPT", ""), ("printf %s \"pre:$PROMPT\"", "pre:"), ("printf %s 'pre:$PROMPT'", "pre:") })
        {
            var cmd = Util.ExpandVars(tpl, Lk, QuoteStyle.Posix);
            var psi = new ProcessStartInfo("/bin/sh") { RedirectStandardOutput = true, UseShellExecute = false };
            psi.ArgumentList.Add("-c");
            psi.ArgumentList.Add(cmd);
            using var proc = Process.Start(psi)!;
            var output = proc.StandardOutput.ReadToEnd();
            proc.WaitForExit();
            Eq(output, prefix + nasty, $"sh round-trip of {tpl}");
        }
    }

    /// Windows PowerShell 5.1 "Legacy" native argument passing (NativeCommandParameterBinder.NeedQuotes):
    /// wrap in "…" when there is whitespace outside (unescaped) double quotes; nothing is escaped.
    static string PsLegacyPass(string arg)
    {
        bool afterBackslash = false;
        int quotes = 0;
        foreach (var c in arg)
        {
            if (c == '"' && !afterBackslash) quotes++;
            else if (char.IsWhiteSpace(c) && quotes % 2 == 0) return "\"" + arg + "\"";
            afterBackslash = c == '\\';
        }
        return arg;
    }

    /// Windows command-line -> argv as MSVC CRT / Rust std / Go parse it.
    static List<string> WinArgv(string cmdline)
    {
        var args = new List<string>();
        int i = 0, n = cmdline.Length;
        while (true)
        {
            while (i < n && cmdline[i] is ' ' or '\t') i++;
            if (i >= n) break;
            var cur = new StringBuilder();
            bool inQ = false;
            while (i < n)
            {
                int bs = 0;
                while (i < n && cmdline[i] == '\\') { bs++; i++; }
                if (i < n && cmdline[i] == '"')
                {
                    cur.Append('\\', bs / 2);
                    if (bs % 2 == 1) { cur.Append('"'); i++; continue; }
                    if (inQ && i + 1 < n && cmdline[i + 1] == '"') { cur.Append('"'); i += 2; continue; }
                    inQ = !inQ; i++; continue;
                }
                cur.Append('\\', bs);
                if (i >= n) break;
                if (!inQ && cmdline[i] is ' ' or '\t') break;
                cur.Append(cmdline[i++]);
            }
            args.Add(cur.ToString());
        }
        return args;
    }

    static void PsNativeRoundTrip()
    {
        foreach (var v in new[]
        {
            "plain", "two words", "it's \"quoted\" text", "\"\"", "a\\b c", "a\\\"b", "ends with \\", "ends\\\\",
            "multi\nline \"x\"\n- item 'y'\n\tend", "\\\\server\\share \"a b\" \\", "--flag-looking \"text\"", "`$(x)` ${y} %z% ^&|<>",
        })
        {
            var argv = WinArgv("kiro-cli chat " + PsLegacyPass(Util.PsNativeEscape(v)));
            var expected = v.EndsWith('\\') && v.Any(char.IsWhiteSpace) ? v + " " : v;
            Eq(argv.Count, 3, $"single argument for {v.Replace("\n", "\\n")}");
            if (argv.Count == 3) Eq(argv[2], expected, "value survives PowerShell + argv parsing");
        }
    }

    static void RemoveVar()
    {
        Eq(Util.RemoveVar("claude $PROMPT", "PROMPT"), "claude", "plain");
        Eq(Util.RemoveVar("kiro-cli chat \"$PROMPT\" --x $PROMPT_FILE", "PROMPT"), "kiro-cli chat --x $PROMPT_FILE", "quoted + keep longer names");
        Eq(Util.RemoveVar("a '${PROMPT}' b", "PROMPT"), "a b", "braces");
    }

    static void Clean() => Eq(Util.CleanTerminalText("\x1b[31mred\x1b[0m\r\nab\rcd\nx\by"), "red\ncd\ny", "escapes, CR, BS");

    static void Time()
    {
        Eq(Util.Iso(0), "1970-01-01T00:00:00.000Z", "epoch");
        Eq(Util.Iso(1_700_000_000_000)[..19], "2023-11-14T22:13:20", "2023");
    }

    static void Merge()
    {
        var u = J.Parse("""{"agentCommand":"kiro-cli $PROMPT","steering":[{"text":"a"}],"skills":[{"name":"x-y","content":"u"}],"prompts":{"review":"R"}}""");
        var p = J.Parse("""{"agentCommand":"","steering":[{"text":"b"}],"prompts":[{"name":"X_Y","content":"p"},{"name":"fix","content":"F"}],"shortcuts":{"save":"Alt+S"}}""");
        var m = Config.Merge(u, p);
        Eq(m.S("agentCommand"), "kiro-cli $PROMPT", "scalar from user (project empty)");
        Eq(m["steering"].Items().Count(), 2, "steering concatenated");
        Eq(m["steering"].Items().ElementAt(1).S("scope"), "project", "steering scope tag");
        Eq(Config.PromptContent(m, "x_y"), "p", "project prompt overrides migrated skill");
        Eq(Config.PromptContent(m, "review"), "R", "legacy prompt object migrated");
        Eq(Config.PromptContent(m, "fix"), "F", "project prompt");
        True(Config.PromptContent(m, "implement")!.Contains("$DETAILS"), "default prompt kept");
        True(m["skills"] is null, "skills removed");
        Eq(m["shortcuts"].S("save"), "Alt+S", "shortcut override");
        Eq(m["shortcuts"].S("quickOpen"), "Mod+P Ctrl+,", "shortcut default kept");
        Eq(Config.PromptVar("my-sec"), "MY_SEC_PROMPT", "prompt var name");
        True(Config.Normalize(J.Parse("""{"a":1}"""))["prompts"] is null, "normalize leaves absent prompts absent");
        var settings = new JsonObject { ["prompts"] = new JsonArray(new JsonObject { ["name"] = "sec", ["content"] = "check $BRANCH" }) };
        Eq(Prompt.Expand("x $SEC_PROMPT y", new Dictionary<string, string> { ["BRANCH"] = "main" }, settings), "x check main y", "named prompt injection");
    }

    static void Snippet()
    {
        Eq(Prompt.SnippetFromText("a\nb\nc\nd\ne\n", 3, 3), "     1 | a\n     2 | b\n>    3 | c\n     4 | d\n     5 | e\n", "snippet with marker");
    }

    static void AgentPaths()
    {
        var dir = Paths.Canonical(Directory.CreateTempSubdirectory("agentdesk-paths-").FullName);
        try
        {
            Directory.CreateDirectory(Path.Combine(dir, "src", "app"));
            File.WriteAllText(Path.Combine(dir, "src", "app", "x.cs"), "");
            var app = new App(dir, "t");
            Eq(app.AgentPath("src/app/x.cs", dir), "src/app/x.cs", "relative stays");
            Eq(app.AgentPath(Path.Combine(dir, "src", "app", "x.cs"), dir), "src/app/x.cs", "absolute inside the folder");
            Eq(app.AgentPath("./src\\app\\x.cs", dir), "src/app/x.cs", "./ and backslashes");
            Eq(app.AgentPath("a/src/app/x.cs", dir), "src/app/x.cs", "diff prefix");
            Eq(app.AgentPath("mr-12/src/app/x.cs", dir), "src/app/x.cs", "worktree folder prefix");
            Eq(app.AgentPath("src/app/gone.cs", dir), "src/app/gone.cs", "deleted file under a real folder is kept");
            Eq(app.AgentPath("/elsewhere/y.cs", dir), "elsewhere/y.cs", "unknown absolute path loses its root only");
        }
        finally { try { Directory.Delete(dir, true); } catch { } }
    }

    static void Remotes()
    {
        string R(string url) => Forge.ParseRemote("o", url) is { } r ? $"{r.Scheme}://{r.Host} {r.Project}" : "null";
        Eq(R("https://git.example.net/me/repo.git"), "https://git.example.net me/repo", "https");
        Eq(R("https://user:secret@gitlab.example.com:8443/group/sub/repo"), "https://gitlab.example.com:8443 group/sub/repo", "port, userinfo dropped");
        Eq(R("git@gitlab.com:group/repo.git"), "https://gitlab.com group/repo", "scp-like ssh");
        Eq(R("ssh://git@code.example.org:2222/me/repo.git"), "https://code.example.org me/repo", "ssh port is not the web port");
        Eq(R("/local/path/repo"), "null", "local path");
        Eq(R("https://host/../x"), "null", "no dot segments");
        Eq(Forge.KindOf(JsonNode.Parse("""{"forgeCli":"berg"}""")!), "forgejo", "berg means Forgejo");
        Eq(Forge.KindOf(JsonNode.Parse("""{"forgeCli":""}""")!), "", "off");
    }

    static void History()
    {
        var session = JsonNode.Parse("""
            {"id":"s","rounds":[{"n":1,"action":"review","response":{"summary":"OLD AGENT OUTPUT"}}],
             "comments":[
               {"id":"a1","author":"agent","file":"x.cs","line":3,"status":"rejected","text":"🤖 null check\n\n---\n🤖 AI Reviewed",
                "replies":[{"author":"user","text":"caller validates"}]},
               {"id":"u1","author":"user","file":"y.cs","line":1,"status":"open","text":"open one"},
               {"id":"a2","author":"agent","file":"z.cs","line":9,"status":"accepted","text":"fix it"}]}
            """)!;
        var h = Prompt.FormatHistory(session, 10000, new HashSet<string> { "a2" });
        True(!h.Contains("OLD AGENT OUTPUT"), "no earlier agent output");
        True(h.Contains("REJECTED") && h.Contains("↳ human: caller validates"), "rejection with reason");
        True(!h.Contains("open one") && !h.Contains("fix it"), "open/excluded comments left to $COMMENTS");
        True(h.Contains("    🤖 AI Reviewed"), "multi-line text indented");
    }

    static void PtyEcho()
    {
        if (OperatingSystem.IsWindows()) return;
        using var p = Pty.Spawn(["/bin/sh", "-c", "stty size; printf hello; exit 3"], "/", new Dictionary<string, string>(), 120, 40);
        var output = new StringBuilder();
        var reader = new Thread(() =>
        {
            var buf = new byte[4096];
            try
            {
                int n;
                while ((n = p.Output.Read(buf, 0, buf.Length)) > 0)
                {
                    lock (output) output.Append(Encoding.UTF8.GetString(buf, 0, n));
                    lock (output) if (output.ToString().Contains("hello")) break;
                }
            }
            catch { }
        }) { IsBackground = true };
        reader.Start();
        var code = p.WaitForExit();
        reader.Join(3000);
        Eq(code, 3, "exit code through the helper");
        string s;
        lock (output) s = output.ToString();
        True(s.Contains("hello"), $"output contains hello (got {s.Replace("\r", "\\r").Replace("\n", "\\n")})");
        True(s.Contains("40 120"), $"initial window size applied (stty size = rows cols; got {s.Replace("\r", "\\r").Replace("\n", "\\n")})");
    }
}
