// Application state and the orchestration of agent runs, hooks and terminals.
using System.Text;
using System.Text.Json.Nodes;

namespace AgentDesk;

public sealed class Prepared
{
    public long N;
    public string Prompt = "", Command = "", CommandTemplate = "", PromptFile = "", ResponseFile = "", Details = "", Base = "";
    public List<string> Argv = [];
    public List<string> CommentIds = [];
    public JsonObject Compare = new();
    public List<string> Warnings = [];
    public Dictionary<string, string> Vars = [];
    public string Key = "";
    /// The folder the agent runs in: the session's worktree (see App.SessionDir).
    public string Dir = "";
    public DateTime At = DateTime.UtcNow;
}

public sealed class App
{
    readonly object _paths = new();
    string _home, _root;
    public readonly string UserDir;
    public readonly string Token;
    /// Short stable id of this project (see Projects.IdFor); the browser addresses it with /?p=<id>.
    public string Id = "";
    /// Set when the project is closed: background loops stop.
    public volatile bool Closed;
    public readonly Hub Hub = new();
    public readonly Terms Terms = new();
    public readonly Store Store;
    /// Guards session files (load → modify → save). Re-entrant.
    public readonly object Lock = new();
    public App(string home, string token)
    {
        _home = _root = home;
        Token = token;
        UserDir = Path.Combine(Util.HomeDir(), Config.DirName);
        Store = new Store(Path.Combine(home, Config.DirName));
    }

    public string Home { get { lock (_paths) return _home; } }
    public string Root { get { lock (_paths) return _root; } set { lock (_paths) _root = value; } }
    public string Data => Path.Combine(Home, Config.DirName);
    public string UserSettingsPath => Path.Combine(UserDir, "settings.json");
    public string ProjectSettingsPath => Path.Combine(Data, "settings.json");
    public JsonObject Settings() => Config.Merge(Config.Load(UserSettingsPath), ProjectSettings());

    // ---------------------------------------------------------------- project settings trust
    // .agentdesk/settings.json comes with the repository, so a cloned or pulled project could set the
    // agent command, hooks, shells or browser command, i.e. run code as this user. Project settings
    // are therefore ignored until the user has seen and approved the exact file content (SHA-256),
    // and again after every change to the file that did not come from this app.
    public string TrustPath => Path.Combine(UserDir, "trusted-projects.json");
    readonly object _trust = new();

    /// Current project settings file: (exists, sha256 hex, raw text).
    public (bool Exists, string Hash, string Text) ProjectSettingsFile()
    {
        var p = ProjectSettingsPath;
        if (!File.Exists(p)) return (false, "", "");
        var bytes = File.ReadAllBytes(p);
        return (true, Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(bytes)), Encoding.UTF8.GetString(bytes));
    }

    string TrustKey => Paths.Canonical(Home);

    /// The approved hash for this project ("" = never approved).
    public string TrustedHash()
    {
        lock (_trust) return Config.Load(TrustPath).S(TrustKey);
    }

    public void SetTrustedHash(string hash)
    {
        lock (_trust)
        {
            var t = Config.Load(TrustPath);
            if (hash.Length == 0) t.Remove(TrustKey); else t[TrustKey] = hash;
            Config.Save(TrustPath, t);
        }
    }

    public bool ProjectSettingsTrusted()
    {
        var f = ProjectSettingsFile();
        return !f.Exists || f.Hash == TrustedHash();
    }

    /// Project settings when approved, else empty. Parses the same bytes that were hashed.
    public JsonObject ProjectSettings()
    {
        var f = ProjectSettingsFile();
        if (!f.Exists || f.Hash != TrustedHash()) return new JsonObject();
        if (J.Parse(f.Text) is JsonObject o) return o;
        Console.Error.WriteLine($"warning: ignoring invalid settings file {ProjectSettingsPath}");
        return new JsonObject();
    }

    /// Write project settings from the UI. Refused while the file on disk is unapproved (so an edit cannot
    /// silently approve someone else's content); the written file is approved, the user authored it.
    public void SaveProjectSettings(JsonNode v)
    {
        lock (_trust)
        {
            if (!ProjectSettingsTrusted())
                throw new UserError("The project settings file is not approved yet. Review it first (status bar: \"project settings ignored\").");
            Config.Save(ProjectSettingsPath, v);
            SetTrustedHash(ProjectSettingsFile().Hash);
        }
    }
    public void Emit(JsonNode ev) => Hub.Send(ev);

    static string RoundFile(long n, string what) => $"round-{n}.{what}";

    /// Start in the folder the active session works in (a review worktree), not the folder agentdesk was started in.
    public void FollowActiveSession()
    {
        try
        {
            var sid = Store.State().S("activeSession");
            if (sid.Length == 0) return;
            var w = Store.Load(sid).S("worktree");
            if (Store.Load(sid).S("status") != "closed" && w.Length > 0 && w != Root && Directory.Exists(w) && Git.Worktrees(Root).Any(x => x?.S("path") == Paths.Canonical(w))) Root = Paths.Canonical(w);
        }
        catch { /* no session or not a repository: stay in the start folder */ }
    }

    string RecentPath => Path.Combine(UserDir, "recent.json");
    public List<string> Recent() => Config.LoadAny(RecentPath).StrList();

    public void AddRecent(string p)
    {
        var list = Recent();
        list.Remove(p);
        list.Insert(0, p);
        Config.Save(RecentPath, J.StrArr(list.Take(20)));
    }

    public void RemoveRecent(string p)
    {
        var list = Recent();
        list.Remove(p);
        Config.Save(RecentPath, J.StrArr(list));
    }

    /// Load, mutate and save a session under the session lock; notifies the UI.
    public T ModifySession<T>(string id, Func<JsonObject, T> f)
    {
        T r;
        lock (Lock)
        {
            var s = Store.Load(id);
            r = f(s);
            Store.Save(s);
        }
        Emit(new JsonObject { ["type"] = "session", ["id"] = id });
        return r;
    }

    public void ModifySession(string id, Action<JsonObject> f) => ModifySession<int>(id, s => { f(s); return 0; });

    /// Resolve a client-supplied relative path safely inside the active root.
    public string Resolve(string rel)
    {
        var root = Root;
        rel = rel.TrimStart('/', '\\');
        foreach (var part in rel.Split('/', '\\'))
            if (part == ".." || part.Contains(':')) throw new UserError($"invalid path: {rel}");
        if (Path.IsPathRooted(rel)) throw new UserError($"invalid path: {rel}");
        var p = rel.Length == 0 ? root : Path.GetFullPath(Path.Combine(root, rel));
        // the closest existing ancestor (after symlinks) must stay inside the root
        var probe = p;
        while (!Path.Exists(probe))
        {
            var parent = Path.GetDirectoryName(probe);
            if (parent is null) break;
            probe = parent;
        }
        if (!Paths.IsUnder(Paths.Canonical(probe), Paths.Canonical(root))) throw new UserError("path escapes the project");
        return p;
    }

    /// The folder session `s` works in: its worktree while that still exists, else the active root.
    public string SessionDir(JsonObject s) => s.S("worktree") is { Length: > 0 } w && Directory.Exists(w) ? w : Root;

    /// Agents do not always give the path relative to the project as asked: absolute paths (often in a review
    /// worktree), backslashes, "./" or extra leading folders. Turn such a path into one relative to `dir`.
    public string AgentPath(string file, string dir)
    {
        var f = file.Trim().Replace('\\', '/');
        while (f.StartsWith("./")) f = f[2..];
        if (f.Length == 0) return f;
        bool Exists(string rel) => !rel.Split('/').Contains("..") && File.Exists(Path.Combine(dir, rel));
        if (Path.IsPathRooted(f) || (f.Length > 2 && f[1] == ':' && f[2] == '/'))
        {
            var full = Paths.Canonical(f);
            var roots = new List<string> { dir, Root, Home };
            roots.AddRange(Git.Worktrees(dir).Select(w => w.S("path")));
            foreach (var r in roots.Where(r => r.Length > 0).Select(Paths.Canonical).Distinct())
                if (Paths.IsUnder(full, r) && full.Length > r.Length) return Path.GetRelativePath(r, full).Replace('\\', '/');
            f = f.TrimStart('/');
        }
        if (Exists(f)) return f;
        // "a/src/x.cs" (diff prefix), "mr-12/src/x.cs", "<repo>/src/x.cs": drop leading folders until the file exists
        var parts = f.Split('/');
        for (int i = 1; i < Math.Min(parts.Length, 5); i++)
        {
            // a leading folder that exists here is real (the file may just be deleted): keep the path
            if (Directory.Exists(Path.Combine(dir, string.Join('/', parts[..i])))) break;
            var rest = string.Join('/', parts[i..]);
            if (Exists(rest)) return rest;
        }
        return f;
    }

    /// Repair agent comment paths of session `s` (imported before AgentPath existed, or written with a different root).
    public bool FixCommentPaths(JsonObject s)
    {
        var dir = SessionDir(s);
        var changed = false;
        foreach (var c in s["comments"].Items().OfType<JsonObject>())
        {
            var f = c.S("file");
            if (f.Length == 0 || c.S("author") != "agent" || (!Path.IsPathRooted(f) && File.Exists(Path.Combine(dir, f)))) continue;
            var fixedPath = AgentPath(f, dir);
            if (fixedPath != f) { c["file"] = fixedPath; changed = true; }
        }
        return changed;
    }

    public string Rel(string p)
    {
        var r = Path.GetRelativePath(Root, p);
        return r.Replace('\\', '/');
    }

    public List<string> Shell(JsonNode settings)
    {
        var sh = settings["shell"].StrList();
        return sh.Count > 0 ? sh : Config.Defaults()["shell"].StrList();
    }

    /// Expand a command template and wrap it into the configured shell.
    public (List<string> Argv, string Cmd) CommandArgv(JsonNode settings, string template, Dictionary<string, string> vars)
    {
        var sh = Shell(settings);
        var style = Util.QuoteStyleFor(sh[0]);
        var cmd = Prompt.ExpandCommand(template, vars, settings, style);
        if (style == QuoteStyle.PowerShell && sh[^1].ToLowerInvariant() is "-command" or "-c")
        {
            // -EncodedCommand avoids every quoting pitfall between us and PowerShell itself
            sh[^1] = "-EncodedCommand";
            sh.Add(Convert.ToBase64String(Encoding.Unicode.GetBytes(Util.PsPreamble + cmd)));
        }
        else sh.Add(style == QuoteStyle.PowerShell ? Util.PsPreamble + cmd : cmd);
        return (sh, cmd);
    }

    public Dictionary<string, string> BaseVars(string? dir = null)
    {
        var root = dir ?? Root;
        return new()
        {
            ["PROJECT_DIR"] = root,
            ["BRANCH"] = Git.CurrentBranch(root),
            ["DATA_DIR"] = Data,
        };
    }

    static Dictionary<string, string> EnvFromVars(Dictionary<string, string> vars)
    {
        var env = new Dictionary<string, string>();
        foreach (var k in new[] { "PROMPT_FILE", "RESPONSE_FILE", "SESSION_ID", "SESSION_DIR", "PROJECT_DIR", "CONTEXT", "BRANCH", "BASE" })
            if (vars.TryGetValue(k, out var v)) env["AD_" + k] = v;
        return env;
    }

    /// Appended to a review of a session that was reviewed before.
    public const string ReReviewNote = """
## Re-review
Look at the human reviewer's notes and at the changes to the code since the last review, if there are any, and re-review those changes and notes. If an earlier comment needs to be reopened (it is marked resolved, rejected or fixed but the problem is still there), reopen it: add {"id": "<id of that comment>", "status": "reopen", "text": "<why it is not resolved>"} to "comments" instead of writing it as a new finding.
""";

    public Prepared PrepareRun(JsonObject session, string action, string details, string? promptOverride)
    {
        if (action is not ("review" or "fix" or "implement" or "adapt")) throw new UserError($"unknown action {action}");
        var settings = Settings();
        // a session works in its own worktree, whichever folder the window shows right now
        var root = action == "adapt" ? Root : SessionDir(session);
        var sid = session.S("id");
        var sdir = Store.SessionDir(sid);
        long n = Store.NextRound(session);
        var responseFile = Path.Combine(sdir, RoundFile(n, "response.json"));
        var promptFile = Path.Combine(sdir, RoundFile(n, "prompt.md"));
        var defaultBase = Git.DefaultBase(root, settings.S("baseBranch"));
        var (cmpFrom, cmpTo, cmpDots) = Prompt.CompareSpec(session, defaultBase);
        var compare = Git.Compare(root, cmpFrom, cmpTo, cmpDots, fingerprints: false);
        var compareText = Prompt.CompareText(compare, Git.CurrentBranch(root));
        if (string.IsNullOrWhiteSpace(details)) details = session.S("details");
        var comments = Prompt.SelectComments(session, action);
        var max = (int)Math.Max(settings.L("historyMaxChars"), 2000);

        var vars = BaseVars(root);
        vars["SESSION_ID"] = sid;
        vars["SESSION_DIR"] = sdir;
        vars["RESPONSE_FILE"] = responseFile;
        vars["PROMPT_FILE"] = promptFile;
        vars["BASE"] = cmpFrom;
        vars["COMPARE"] = compareText;
        vars["COMPARE_FROM"] = cmpFrom;
        vars["COMPARE_TO"] = cmpTo.Length == 0 ? "working tree" : cmpTo;
        vars["CONTEXT"] = action;
        vars["DETAILS"] = details;
        var commentsText = Prompt.FormatComments(root, comments, action);
        var historyText = Prompt.FormatHistory(session, max, comments.Select(c => c.S("id")).ToHashSet());
        vars["COMMENTS"] = commentsText;
        vars["HISTORY"] = historyText;
        if (action == "adapt")
        {
            var count = (int)Math.Clamp(settings.L("adaptSessionCount"), 1, 100);
            var recent = Store.List().Where(s => s.S("kind") != "adapt" && s.S("id") != sid).Take(count).ToList();
            vars["SESSIONS"] = Prompt.FormatSessions(Store, recent, max * 3);
            vars["CURRENT_STEERING"] = Prompt.FormatSteeringList(settings);
        }

        var template = Config.PromptContent(settings, action);
        if (string.IsNullOrWhiteSpace(template))
            throw new UserError($"No prompt named '{action}' (${Config.PromptVar(action)}). Add it in the Steering & prompts panel.");
        var body = Prompt.Expand(template, vars, settings);
        // Never silently drop context the template forgot to reference.
        bool explicitCompare = session["compare"].S("from").Length > 0;
        if (!template.Contains("COMPARE") && (action is "review" or "fix" || explicitCompare) && action != "adapt")
            body = compareText.TrimEnd() + "\n\n" + body;
        if (!template.Contains("DETAILS") && details.Trim().Length > 0)
            body += action == "review"
                ? "\n\n## Task requirements\nWhat these changes are meant to do. Check that they meet these requirements and report anything missing, different or beyond them.\n\n" + details
                : "\n\n## Task\n" + details;
        if (!template.Contains("COMMENTS") && commentsText.Length > 0) body += "\n\n" + commentsText;
        if (!template.Contains("HISTORY") && historyText.Length > 0) body += "\n\n" + historyText;
        if (action == "review" && session["rounds"].Items().Any(r => r.S("action") == "review"))
            body += "\n\n" + ReReviewNote;
        var promptText = !string.IsNullOrWhiteSpace(promptOverride) ? promptOverride! : Prompt.WithSteering(body, settings, action);
        vars["PROMPT"] = promptText;
        var commandTemplate = Config.CommandFor(settings, action);
        if (string.IsNullOrWhiteSpace(commandTemplate)) throw new UserError($"No command configured for '{action}'. Set agentCommand in Settings.");
        var (argv, command) = CommandArgv(settings, commandTemplate, vars);
        var warnings = new List<string>();
        var total = argv.Sum(a => a.Length + 1);
        if (OperatingSystem.IsWindows() && total > 30000)
            warnings.Add($"Command line is {total} chars; Windows limits it to 32767. Use $PROMPT_FILE in the command or reduce historyMaxChars.");
        if (!commandTemplate.Contains("PROMPT")) warnings.Add("The command template does not reference $PROMPT or $PROMPT_FILE.");
        return new Prepared
        {
            N = n, Dir = root, Prompt = promptText, Command = command, CommandTemplate = commandTemplate, Argv = argv,
            PromptFile = promptFile, ResponseFile = responseFile, CommentIds = comments.Select(c => c.S("id")).ToList(),
            Details = details, Base = cmpFrom, Compare = new JsonObject { ["from"] = cmpFrom, ["to"] = cmpTo, ["dots"] = cmpDots },
            Warnings = warnings, Vars = vars, Key = PreparedKey(sid, action, details, n),
        };
    }

    // The last preview, reused by StartRun so launching does not redo all the git work (slow on
    // Windows) and launches exactly what the preview showed.
    Prepared? _preview;
    static string PreparedKey(string sid, string action, string details, long n) => $"{sid}\n{action}\n{n}\n{details}";

    public Prepared Preview(JsonObject session, string action, string details)
    {
        var p = PrepareRun(session, action, details, null);
        p.Key = PreparedKey(session.S("id"), action, details, p.N);
        _preview = p;
        return p;
    }

    /// Reuse the preview when it is for the same session/action/details/round and recent; else prepare anew.
    Prepared PrepareForStart(JsonObject session, string action, string details, string? promptOverride)
    {
        var cached = _preview;
        long n = Store.NextRound(session);
        if (cached is null || cached.Key != PreparedKey(session.S("id"), action, details, n) || DateTime.UtcNow - cached.At > TimeSpan.FromMinutes(30))
            return PrepareRun(session, action, details, promptOverride);
        _preview = null;
        if (string.IsNullOrWhiteSpace(promptOverride)) return cached;
        var vars = new Dictionary<string, string>(cached.Vars) { ["PROMPT"] = promptOverride! };
        var (argv, command) = CommandArgv(Settings(), cached.CommandTemplate, vars);
        cached.Prompt = promptOverride!;
        cached.Argv = argv;
        cached.Command = command;
        cached.Vars = vars;
        return cached;
    }

    public JsonObject StartRun(string sid, string action, string details, string? promptOverride, int cols, int rows)
    {
        Term term;
        Prepared p;
        lock (Lock)
        {
            var session = Store.Load(sid);
            p = PrepareForStart(session, action, details, promptOverride);
            var sdir = Store.SessionDir(sid);
            Directory.CreateDirectory(sdir);
            File.WriteAllText(p.PromptFile, p.Prompt);
            try { File.WriteAllText(Path.Combine(sdir, RoundFile(p.N, "command.txt")), p.Command); } catch { }
            try { File.Delete(p.ResponseFile); } catch { }
            var settings = Settings();
            var vars = BaseVars(p.Dir);
            vars["PROMPT_FILE"] = p.PromptFile;
            vars["RESPONSE_FILE"] = p.ResponseFile;
            vars["SESSION_ID"] = sid;
            vars["SESSION_DIR"] = sdir;
            vars["CONTEXT"] = action;
            vars["BASE"] = p.Base;
            long n = p.N;
            try
            {
                term = Terms.Spawn(Hub, new SpawnOpts($"{action} #{n}", "agent", p.CommandTemplate, p.Argv, p.Dir, EnvFromVars(vars), cols, rows,
                    Path.Combine(sdir, RoundFile(n, "terminal.log")), (sid, n)), (_, code) =>
                {
                    try
                    {
                        ModifySession(sid, s =>
                        {
                            if (s["rounds"].Items().FirstOrDefault(r => r.L("n") == n) is JsonObject r)
                            {
                                r["ended"] = Util.Now();
                                r["exitCode"] = code;
                                r["status"] = code == 0 ? "done" : "failed";
                            }
                        });
                        Store.Event(sid, new JsonObject { ["type"] = "round-ended", ["round"] = n, ["exitCode"] = code });
                        ImportResponse(sid, n, false);
                    }
                    catch (Exception e) { Console.Error.WriteLine($"round end handling failed: {e.Message}"); }
                });
            }
            catch (UserError) { throw; }
            catch (Exception e) { throw new UserError($"failed to start '{p.Argv.FirstOrDefault()}': {e.Message}"); }

            var round = new JsonObject
            {
                ["n"] = n, ["action"] = action, ["status"] = "running", ["started"] = Util.Now(),
                ["termId"] = term.Id, ["commandTemplate"] = p.CommandTemplate,
                ["promptFile"] = RoundFile(n, "prompt.md"), ["commandFile"] = RoundFile(n, "command.txt"),
                ["logFile"] = RoundFile(n, "terminal.log"), ["responseFile"] = RoundFile(n, "response.json"),
                ["details"] = p.Details, ["base"] = p.Base, ["compare"] = p.Compare.DeepClone(),
                ["steering"] = J.StrArr(Prompt.SteeringFor(settings, action)),
                ["commentIds"] = J.StrArr(p.CommentIds),
                ["edited"] = !string.IsNullOrWhiteSpace(promptOverride),
            };
            session.Arr("rounds").Add(round);
            foreach (var c in session["comments"].Items().OfType<JsonObject>())
                if (p.CommentIds.Contains(c.S("id"))) c.Arr("sentInRounds").Add(n);
            if (session.S("base").Length == 0 && action != "adapt") session["base"] = p.Base;
            Store.Save(session);
            Store.Event(sid, new JsonObject
            {
                ["type"] = "round-started", ["round"] = n, ["action"] = action, ["command"] = p.CommandTemplate,
                ["promptFile"] = RoundFile(n, "prompt.md"), ["comments"] = p.CommentIds.Count, ["edited"] = promptOverride != null,
            });
        }
        Emit(new JsonObject { ["type"] = "session", ["id"] = sid });
        return new JsonObject { ["term"] = term.Info(), ["round"] = p.N, ["warnings"] = J.StrArr(p.Warnings) };
    }

    /// Read round-N.response.json (if new/changed) into the session.
    public bool ImportResponse(string sid, long n, bool force)
    {
        var path = Path.Combine(Store.SessionDir(sid), RoundFile(n, "response.json"));
        if (!File.Exists(path)) return false;
        var mtime = Util.MtimeMs(path);
        {
            var s = Store.Load(sid);
            var r = s["rounds"].Items().FirstOrDefault(x => x.L("n") == n);
            if (!force && r.L("responseMtime") == mtime) return false;
        }
        var text = File.ReadAllText(path);
        if (text.Trim().Length == 0) return false;
        var resp = Prompt.ParseResponse(text);
        int imported = 0;
        ModifySession(sid, s =>
        {
            var round = s["rounds"].Items().FirstOrDefault(r => r.L("n") == n) as JsonObject;
            var action = round.S("action");
            if (round != null)
            {
                var rj = new JsonObject { ["summary"] = resp.S("summary") };
                if (resp.S("text").Length > 0) rj["text"] = resp.S("text");
                if (action != "review" && resp["comments"].Items().Any()) rj["comments"] = resp["comments"]!.DeepClone();
                if (resp["comments"].Items().Any(c => c.S("text").Trim().Length > 0)) rj["commentsImported"] = true;
                round["response"] = rj;
                round["responseMtime"] = mtime;
            }
            if (action is "review" or "fix" or "implement")
            {
                // Re-imports (the file is rewritten while the agent works) replace this round's earlier import.
                var cs = s.Arr("comments");
                static string Key(JsonNode c) => $"{c.S("file")}\n{c.L("line")}\n{c.S("text").Trim()}";
                var previous = new HashSet<string>();
                foreach (var old in cs.Where(c => c.S("author") == "agent" && c.L("round") == n && c.S("status") == "pending").ToList())
                {
                    previous.Add(Key(old));
                    cs.Remove(old);
                }
                foreach (var c in cs.OfType<JsonObject>())
                    if (c["replies"] is JsonArray reps)
                        foreach (var old in reps.Where(r => r.S("author") == "agent" && r.L("round") == n).ToList()) reps.Remove(old);
                foreach (var c in resp["comments"].Items())
                {
                    var text = c.S("text").Trim();
                    if (text.Length == 0) continue;
                    // Fix / implement: {"id": "<comment id>", "status": "fixed|declined", "text": …} answers an
                    // existing comment (shown as an agent reply on it); everything else is a new comment.
                    // Review: {"id": …, "status": "reopen", "text": …} reopens an earlier comment.
                    var st = c.S("status").Trim().ToLowerInvariant();
                    var reopen = action == "review" && st is "reopen" or "reopened";
                    var target = (action != "review" || reopen) && c.S("id").Length > 0
                        ? cs.OfType<JsonObject>().FirstOrDefault(x => x.S("id") == c.S("id")) : null;
                    if (target != null && reopen)
                    {
                        var was = target.S("status");
                        if (target.S("author") == "agent") { if (was is "resolved" or "rejected") target["status"] = was == "resolved" ? "accepted" : "pending"; }
                        else if (was != "open") target["status"] = "open";
                        target.Arr("replies").Add(new JsonObject
                        {
                            ["author"] = "agent", ["text"] = text, ["status"] = "reopened", ["round"] = n, ["at"] = Util.Now(),
                        });
                        Store.Unreview(s, target.S("file"));
                        imported++;
                        continue;
                    }
                    if (target != null)
                    {
                        target.Arr("replies").Add(new JsonObject
                        {
                            ["author"] = "agent", ["text"] = text, ["status"] = st is "fixed" or "declined" ? st : "",
                            ["round"] = n, ["at"] = Util.Now(),
                        });
                        imported++;
                        continue;
                    }
                    var file = AgentPath(c.S("file"), SessionDir(s));
                    if (file.Length == 0 && action != "review") continue; // a summary line, not anchored anywhere
                    var added = new JsonObject
                    {
                        ["id"] = Util.ShortId(), ["author"] = "agent", ["file"] = file.Replace('\\', '/'),
                        ["line"] = c.L("line"), ["endLine"] = c.L("endLine"), ["severity"] = c.S("severity"), ["text"] = text,
                        ["status"] = "pending", ["round"] = n, ["created"] = Util.Now(),
                    };
                    cs.Add(added);
                    // only a finding that is new (not the same one re-imported) reopens the file
                    if (!previous.Contains(Key(added))) Store.Unreview(s, added.S("file"));
                    imported++;
                }
            }
            if (action == "adapt")
            {
                var sugg = new JsonArray();
                foreach (var x in resp["suggestions"].Items().OfType<JsonObject>())
                {
                    var c = (JsonObject)x.DeepClone();
                    c["id"] = Util.ShortId();
                    c["status"] = "pending";
                    sugg.Add(c);
                }
                imported = sugg.Count;
                s["suggestions"] = sugg;
            }
        });
        Store.Event(sid, new JsonObject { ["type"] = "response-imported", ["round"] = n, ["items"] = imported });
        return true;
    }

    /// Poll response files of running agent terminals (interactive agents never exit).
    public void WatchResponses()
    {
        _ = Task.Run(async () =>
        {
            while (!Closed)
            {
                await Task.Delay(2000);
                foreach (var t in Terms.All())
                    if (t.Session is { } s && t.ExitCode is null)
                        try { ImportResponse(s.Sid, s.Round, false); } catch { }
            }
        });
    }

    public Term SpawnPlain(string title, string kind, List<string> argv, int cols, int rows) =>
        Terms.Spawn(Hub, new SpawnOpts(title, kind, string.Join(" ", argv), argv, Root, new Dictionary<string, string>(), cols, rows));

    public Term SpawnShell(int cols, int rows)
    {
        var argv = Settings()["interactiveShell"].StrList();
        if (argv.Count == 0) argv = Config.Defaults()["interactiveShell"].StrList();
        return SpawnPlain(Path.GetFileName(argv[0]), "shell", argv, cols, rows);
    }

    /// Start the agent interactively in the active folder (terminal panel "+A").
    /// Uses agentTerminalCommand, or agentCommand with $PROMPT removed.
    public Term SpawnAgentTerminal(int cols, int rows)
    {
        var settings = Settings();
        var vars = BaseVars();
        vars["CONTEXT"] = "agent";
        var custom = settings.S("agentTerminalCommand").Trim();
        var template = custom.Length == 0 ? Util.RemoveVar(settings.S("agentCommand"), "PROMPT") : custom;
        if (template.Trim().Length == 0) throw new UserError("No agent command configured. Set 'Agent terminal command' in Settings.");
        // An explicit $PROMPT in the terminal command receives the steering rules only.
        vars["PROMPT"] = Prompt.WithSteering("", settings, "agent").Trim();
        var (argv, _) = CommandArgv(settings, template, vars);
        var first = template.Split(' ', StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() ?? "agent";
        var name = first.Split('/', '\\').Last();
        return Terms.Spawn(Hub, new SpawnOpts(name, "agent", template, argv, Root, EnvFromVars(vars), cols, rows));
    }

    /// Run a user-defined hook (a shell command with optional $PROMPT) in a terminal.
    public Term SpawnHook(JsonNode hook, string ev, JsonNode? extra, string? session, int cols, int rows)
    {
        var settings = Settings();
        var vars = BaseVars();
        vars["CONTEXT"] = ev;
        vars["HOOK_EVENT"] = ev;
        foreach (var (k, v) in extra.Entries())
            if (k.Length > 0 && k.All(c => char.IsAsciiLetterUpper(c) || char.IsAsciiDigit(c) || c == '_') && k != "PROMPT")
                vars[k] = v.IsStr() ? v.S() : v.IsNull() ? "" : v.Dump();
        if (session != null)
        {
            vars["SESSION_ID"] = session;
            vars["SESSION_DIR"] = Store.SessionDir(session);
        }
        var tmp = Path.Combine(Data, "tmp");
        Directory.CreateDirectory(tmp);
        var promptFile = Path.Combine(tmp, $"hook-{ev}-{Util.NowMs()}.prompt.md");
        var raw = hook.S("prompt");
        var promptText = raw.Trim().Length == 0 ? "" : Prompt.WithSteering(Prompt.Expand(raw, vars, settings), settings, ev);
        File.WriteAllText(promptFile, promptText);
        vars["PROMPT"] = promptText;
        vars["PROMPT_FILE"] = promptFile;
        var template = hook.S("command");
        if (template.Trim().Length == 0) throw new UserError($"hook '{hook.S("name")}' has no command");
        var (argv, _) = CommandArgv(settings, template, vars);
        var log = session != null ? Path.Combine(Store.SessionDir(session), $"hook-{ev}-{Util.NowMs()}.log") : null;
        var name = hook.S("name").Length == 0 ? template : hook.S("name");
        var t = Terms.Spawn(Hub, new SpawnOpts($"{ev}: {name}", "hook", template, argv, Root, EnvFromVars(vars), cols, rows, log), (_, code) =>
        {
            if (session != null) Store.Event(session, new JsonObject { ["type"] = "hook-finished", ["event"] = ev, ["hook"] = name, ["exitCode"] = code });
        });
        if (session != null)
            Store.Event(session, new JsonObject { ["type"] = "hook-started", ["event"] = ev, ["hook"] = name, ["command"] = template, ["termId"] = t.Id });
        return t;
    }

    public int Cleanup()
    {
        var days = Settings().L("retentionDays");
        var active = Store.State().S("activeSession");
        var n = Store.Cleanup(days, [active]);
        var tmp = Path.Combine(Data, "tmp");
        if (Directory.Exists(tmp))
        {
            var cutoff = DateTime.UtcNow.AddDays(-1);
            foreach (var e in Directory.EnumerateFileSystemEntries(tmp))
            {
                try
                {
                    if (File.GetLastWriteTimeUtc(e) >= cutoff) continue;
                    if (Directory.Exists(e)) Directory.Delete(e, true); else File.Delete(e);
                }
                catch { }
            }
        }
        return n;
    }
}
