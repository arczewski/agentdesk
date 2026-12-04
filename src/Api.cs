// HTTP routes. Every endpoint requires the per-launch token cookie, an allowed Host header
// and (for POST) a same-origin request carrying X-AgentDesk: 1.
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Http;

namespace AgentDesk;

public static class Api
{
    const string Csp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
                       "connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

    static string CookieName(Projects ps) => $"agentdesk_{ps.Port}";

    static IEnumerable<string> AllowedHosts(Projects ps) =>
        new[] { $"127.0.0.1:{ps.Port}", $"localhost:{ps.Port}" }.Concat(ps.ExtraHosts);

    static bool CtEq(string a, string b) =>
        CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(a), Encoding.UTF8.GetBytes(b));

    static async Task Send(HttpResponse res, int status, string contentType, byte[] body)
    {
        res.StatusCode = status;
        res.ContentType = contentType;
        res.ContentLength = body.Length;
        await res.Body.WriteAsync(body);
    }

    static Task SendJson(HttpResponse res, int status, JsonNode body) =>
        Send(res, status, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(body.Dump()));

    static Task SendErr(HttpResponse res, int status, string msg) => SendJson(res, status, new JsonObject { ["error"] = msg });

    public static async Task Handle(HttpContext ctx, Projects ps)
    {
        var req = ctx.Request;
        var res = ctx.Response;
        res.Headers["Cache-Control"] = "no-store";
        res.Headers["X-Content-Type-Options"] = "nosniff";
        res.Headers["X-Frame-Options"] = "DENY";
        res.Headers["Referrer-Policy"] = "no-referrer";
        var host = req.Headers.Host.ToString();
        if (!AllowedHosts(ps).Any(h => h.Equals(host, StringComparison.OrdinalIgnoreCase)))
        {
            await SendErr(res, 403, "forbidden host");
            return;
        }
        var cookie = req.Cookies[CookieName(ps)];
        bool authed = cookie != null && CtEq(cookie, ps.Token);
        var path = req.Path.Value ?? "/";
        var method = req.Method;
        string Q(string k) => req.Query[k].ToString();

        if (method == "GET" && path is "/" or "/index.html")
        {
            var token = Q("token");
            if (token.Length > 0)
            {
                if (!CtEq(token, ps.Token)) { await Send(res, 403, "text/plain", "invalid token"u8.ToArray()); return; }
                res.Headers["Set-Cookie"] = $"{CookieName(ps)}={ps.Token}; HttpOnly; SameSite=Strict; Path=/";
                res.StatusCode = 302;
                var keep = Q("p");
                res.Headers.Location = keep.Length > 0 && ps.Get(keep) != null ? $"/?p={keep}" : "/";
                return;
            }
            if (!authed)
            {
                await Send(res, 403, "text/plain; charset=utf-8", Encoding.UTF8.GetBytes("agentdesk: open the URL printed in the console (it contains the access token)."));
                return;
            }
            res.Headers["Content-Security-Policy"] = Csp;
            await Send(res, 200, "text/html; charset=utf-8", Assets.Index);
            return;
        }
        if (!authed) { await SendErr(res, 403, "not authorized"); return; }
        if (path.StartsWith("/static/"))
        {
            if (Assets.Get(path["/static/".Length..]) is { } a) await Send(res, 200, a.ContentType, a.Body);
            else await SendErr(res, 404, "not found");
            return;
        }
        if (method == "POST")
        {
            var origin = req.Headers.Origin.ToString();
            bool originOk = origin.Length == 0 || AllowedHosts(ps).Any(h => origin.Equals("http://" + h, StringComparison.OrdinalIgnoreCase));
            if (!originOk || req.Headers["X-AgentDesk"].ToString() != "1") { await SendErr(res, 403, "cross-origin request rejected"); return; }
        }
        // which project: X-AgentDesk-Project header (fetch) or ?p= (the event stream); none = the default project
        var pid = req.Headers["X-AgentDesk-Project"].ToString();
        if (pid.Length == 0) pid = Q("p");
        var app = pid.Length == 0 ? ps.Default : ps.Get(pid);
        if (app == null && !path.StartsWith("/api/projects"))
        {
            await SendJson(res, 410, new JsonObject { ["error"] = "project-closed", ["home"] = ps.ClosedHome(pid) });
            return;
        }
        app ??= ps.Default;
        if (path == "/api/events") { await Events(ctx, app); return; }

        JsonNode b = new JsonObject();
        if (method == "POST")
        {
            using var sr = new StreamReader(req.Body, Encoding.UTF8);
            b = J.Parse(await sr.ReadToEndAsync()) ?? new JsonObject();
        }
        JsonNode? result;
        try
        {
            result = path.StartsWith("/api/projects") ? ProjectsRoute(ps, method, path, b) : Route(app, method, path, Q, b);
        }
        catch (UserError e) { await SendErr(res, 400, e.Message); return; }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or InvalidOperationException)
        {
            await SendErr(res, 400, e.Message);
            return;
        }
        catch (Exception e)
        {
            Console.Error.WriteLine($"{method} {path}: {e}");
            await SendErr(res, 500, "internal error: " + e.Message);
            return;
        }
        if (result is null) await SendErr(res, 404, "no such endpoint");
        else await SendJson(res, 200, result);
    }

    static async Task Events(HttpContext ctx, App app)
    {
        var res = ctx.Response;
        var ct = ctx.RequestAborted;
        res.StatusCode = 200;
        res.ContentType = "text/event-stream";
        var reader = app.Hub.Subscribe(out var unsubscribe);
        try
        {
            await res.WriteAsync(": hello\n\n", ct);
            await res.Body.FlushAsync(ct);
            Task<bool>? wait = null;
            while (!ct.IsCancellationRequested)
            {
                wait ??= reader.WaitToReadAsync(ct).AsTask();
                var done = await Task.WhenAny(wait, Task.Delay(15000, ct));
                if (done == wait)
                {
                    if (!await wait) break;
                    wait = null;
                    var sb = new StringBuilder();
                    while (reader.TryRead(out var msg))
                    {
                        foreach (var l in msg.Split('\n')) sb.Append("data: ").Append(l).Append('\n');
                        sb.Append('\n');
                    }
                    await res.WriteAsync(sb.ToString(), ct);
                }
                else await res.WriteAsync(": ping\n\n", ct);
                await res.Body.FlushAsync(ct);
            }
        }
        catch (OperationCanceledException) { }
        catch (IOException) { }
        finally { unsubscribe(); }
    }

    static int Dim(JsonNode b, string k, int d)
    {
        var v = b.L(k);
        return v <= 0 ? d : (int)Math.Clamp(v, 2, 1000);
    }

    static JsonObject Ok() => new() { ["ok"] = true };

    /// Open projects: list, open a folder (or return it when already open), close one.
    static JsonNode? ProjectsRoute(Projects ps, string method, string path, JsonNode b)
    {
        switch (method, path)
        {
            case ("GET", "/api/projects"): return ps.List();
            case ("POST", "/api/projects/open"):
            {
                var p = b.S("path").Trim();
                if (p.Length == 0) throw new UserError("path required");
                return ps.Info(ps.Open(p));
            }
            case ("POST", "/api/projects/close"): ps.Close(b.S("id")); return ps.List();
        }
        return null;
    }

    static JsonNode? Route(App app, string method, string path, Func<string, string> q, JsonNode b)
    {
        string root() => app.Root;
        switch (method, path)
        {
            case ("GET", "/api/state"): return State(app);
            case ("POST", "/api/worktree/switch"): return WorktreeSwitch(app, b);
            case ("POST", "/api/worktree/add"): return WorktreeAdd(app, b);
            case ("POST", "/api/worktree/remove"): return WorktreeRemove(app, b);

            case ("GET", "/api/browse"): return Browse(q("path"), q("hidden") == "1");
            case ("GET", "/api/recent"): return Recent(app);
            case ("POST", "/api/recent/remove"): app.RemoveRecent(b.S("path")); return Recent(app);

            case ("GET", "/api/fs/list"): return FsList(app, q("path"));
            case ("GET", "/api/fs/read"): return FsRead(app, q("path"));
            case ("GET", "/api/fs/stat"): { var p = app.Resolve(q("path")); return new JsonObject { ["exists"] = Path.Exists(p), ["mtime"] = Util.MtimeMs(p) }; }
            case ("POST", "/api/fs/write"): return FsWrite(app, b);
            case ("POST", "/api/fs/create"): return FsCreate(app, b);
            case ("POST", "/api/fs/delete"): return FsDelete(app, b);
            case ("POST", "/api/fs/rename"): return FsRename(app, b);
            case ("GET", "/api/fs/files"): return FsFiles(app);
            case ("GET", "/api/fs/search"): return FsSearch(app, q("q"), q("case") == "1");

            case ("GET", "/api/git/status"): return Git.Status(root());
            case ("GET", "/api/git/diff"): return GitDiff(app, q);
            case ("GET", "/api/git/show"): return GitShow(app, q("ref"), q("path"));
            case ("GET", "/api/git/branches"): return Git.Branches(root());
            case ("GET", "/api/git/graph"): return Git.Graph(root(), int.TryParse(q("limit"), out var lim) ? lim : 400, q("all") != "0");
            case ("GET", "/api/git/commit"): return GitCommitShow(app, q("hash"));
            case ("GET", "/api/git/commits"): return Git.Commits(root(), Git.CheckedRef(q("range")));
            case ("GET", "/api/git/changes"): return Git.ChangedVs(root(), Git.CheckedRef(q("base")));
            case ("GET", "/api/git/namestatus"): return Git.NameStatus(root(), Git.CheckedRef(q("range")));
            case ("GET", "/api/git/compare"): return GitCompare(app, q);
            case ("GET", "/api/git/defaultbase"): return new JsonObject { ["base"] = Git.DefaultBase(root(), app.Settings().S("baseBranch")) };
            case ("POST", "/api/git/stage"): return GitPaths(app, b, ["add", "-A", "--"]);
            case ("POST", "/api/git/unstage"): return GitUnstage(app, b);
            case ("POST", "/api/git/discard"): return GitDiscard(app, b);
            case ("POST", "/api/git/commit"): return GitCommit(app, b);
            case ("POST", "/api/git/checkout"): return AfterGit(app, Git.Run(root(), "checkout", Git.CheckedRef(b.S("ref"))));
            case ("POST", "/api/git/branch-create"): return GitBranchCreate(app, b);
            case ("POST", "/api/git/branch-delete"): return GitBranchDelete(app, b);
            case ("POST", "/api/git/merge"): return GitMerge(app, b);
            case ("POST", "/api/git/rebase"): return GitRebase(app, b);
            case ("POST", "/api/git/op"): return GitOp(app, b);
            case ("POST", "/api/git/remote"): return GitRemote(app, b);

            case ("GET", "/api/terms"): return new JsonArray(app.Terms.All().Select(t => (JsonNode)t.Info()).ToArray());
            case ("POST", "/api/term/new"): return app.SpawnShell(Dim(b, "cols", 100), Dim(b, "rows", 30)).Info();
            case ("POST", "/api/term/agent"): return app.SpawnAgentTerminal(Dim(b, "cols", 100), Dim(b, "rows", 30)).Info();
            case ("POST", "/api/term/input"):
            {
                var t = app.Terms.Get(b.S("id")) ?? throw new UserError("no such terminal");
                t.Write(Encoding.UTF8.GetBytes(b.S("data")));
                return Ok();
            }
            case ("POST", "/api/term/resize"): app.Terms.Get(b.S("id"))?.Resize(Dim(b, "cols", 80), Dim(b, "rows", 24)); return Ok();
            case ("POST", "/api/term/kill"): app.Terms.Get(b.S("id"))?.Kill(); return Ok();
            case ("POST", "/api/term/close"):
                app.Terms.Remove(b.S("id"));
                app.Emit(new JsonObject { ["type"] = "term-closed", ["id"] = b.S("id") });
                return Ok();
            case ("GET", "/api/term/buffer"):
            {
                var t = app.Terms.Get(q("id")) ?? throw new UserError("no such terminal");
                var (data, end) = t.Snapshot();
                return new JsonObject { ["data"] = Convert.ToBase64String(data), ["end"] = end, ["info"] = t.Info() };
            }

            case ("GET", "/api/sessions"): return SessionsList(app);
            case ("GET", "/api/session"): return SessionGet(app, q("id"));
            case ("GET", "/api/session/file"):
            {
                var text = app.Store.ReadFile(q("id"), q("name")) ?? throw new UserError("file not found");
                return new JsonObject { ["name"] = q("name"), ["content"] = q("clean") == "1" ? Util.CleanTerminalText(text) : text };
            }
            case ("POST", "/api/session/new"): return SessionNew(app, b);
            case ("POST", "/api/session/activate"):
            {
                var id = b.S("id");
                if (id.Length > 0 && app.FixCommentPaths(app.Store.Load(id))) app.ModifySession(id, s => app.FixCommentPaths(s));
                app.Store.SetState("activeSession", id);
                app.Emit(new JsonObject { ["type"] = "session", ["id"] = id });
                return Ok();
            }
            case ("POST", "/api/session/update"): return SessionUpdate(app, b);
            case ("GET", "/api/session/raw"):
            {
                var id = q("id");
                var p = Path.Combine(app.Store.SessionDir(id), "session.json");
                if (!File.Exists(p)) throw new UserError($"session {id} not found");
                return new JsonObject { ["path"] = p, ["text"] = File.ReadAllText(p) };
            }
            case ("POST", "/api/session/raw"): return SessionRawSave(app, b);
            case ("POST", "/api/session/round/delete"): return RoundDelete(app, b);
            case ("POST", "/api/session/delete"):
            {
                var id = b.S("id");
                Directory.Delete(app.Store.SessionDir(id), true);
                if (app.Store.State().S("activeSession") == id) app.Store.SetState("activeSession", "");
                app.Emit(new JsonObject { ["type"] = "session", ["id"] = id });
                return Ok();
            }
            case ("POST", "/api/comment/add"): return CommentAdd(app, b);
            case ("POST", "/api/comment/update"): return CommentUpdate(app, b);
            case ("POST", "/api/comment/delete"): return CommentDelete(app, b);
            case ("GET", "/api/forge/mrs"): return ForgeList(app);
            case ("POST", "/api/forge/link"): return ForgeLink(app, b);
            case ("POST", "/api/review/worktree"): return ReviewWorktree(app, b);
            case ("POST", "/api/review/worktree-remove"): return ReviewWorktreeRemove(app, b);
            case ("POST", "/api/forge/push"): return ForgePush(app, b);
            case ("POST", "/api/run/preview"): return RunPreview(app, b);
            case ("POST", "/api/run/start"):
                return app.StartRun(b.S("sessionId"), b.S("action"), b.S("details"), b["prompt"].IsStr() ? b.S("prompt") : null, Dim(b, "cols", 120), Dim(b, "rows", 32));
            case ("POST", "/api/run/import"): return new JsonObject { ["imported"] = app.ImportResponse(b.S("sessionId"), b.L("round"), true) };
            case ("POST", "/api/adapt/apply"): return AdaptApply(app, b);

            case ("GET", "/api/settings"): return SettingsGet(app);
            case ("GET", "/api/project/trust"): return ProjectTrustGet(app);
            case ("POST", "/api/project/trust"): return ProjectTrustSet(app, b);
            case ("POST", "/api/settings/save"): return SettingsSave(app, b);
            case ("POST", "/api/hook/run"):
            {
                var hook = app.Settings()["hooks"].Items().FirstOrDefault(h => h.S("id") == b.S("hookId")) ?? throw new UserError("hook not found");
                var sid = b.S("sessionId");
                return app.SpawnHook(hook, b.S("event"), b["vars"], sid.Length == 0 ? null : sid, Dim(b, "cols", 120), Dim(b, "rows", 30)).Info();
            }
            case ("POST", "/api/cleanup"): return new JsonObject { ["removed"] = app.Cleanup() };
        }
        return null;
    }

    // ---------------------------------------------------------------- state & worktrees

    static JsonObject State(App app)
    {
        var root = app.Root;
        var home = app.Home;
        return new JsonObject
        {
            ["id"] = app.Id, ["home"] = home, ["root"] = root, ["name"] = Path.GetFileName(root), ["homeName"] = Path.GetFileName(home),
            ["platform"] = OperatingSystem.IsWindows() ? "windows" : OperatingSystem.IsMacOS() ? "macos" : "linux",
            ["branch"] = Git.CurrentBranch(root), ["isRepo"] = Git.GitDir(root) != null, ["worktrees"] = Git.Worktrees(root),
            ["activeSession"] = app.Store.State().S("activeSession"), ["dataDir"] = app.Data,
            ["userSettingsPath"] = app.UserSettingsPath, ["projectSettingsPath"] = app.ProjectSettingsPath,
            ["projectSettingsTrusted"] = app.ProjectSettingsTrusted(),
            ["version"] = typeof(Api).Assembly.GetName().Version?.ToString(3) ?? "",
        };
    }

    static JsonObject WorktreeSwitch(App app, JsonNode b)
    {
        var p = b.S("path");
        if (!Directory.Exists(p)) throw new UserError($"not a directory: {p}");
        var canon = Paths.Canonical(p);
        var known = Git.Worktrees(app.Root).Any(w => w.S("path") == canon) || canon == app.Home;
        if (!known) throw new UserError("not a worktree of this repository");
        app.Root = canon;
        app.Emit(new JsonObject { ["type"] = "root", ["root"] = canon });
        return State(app);
    }

    static JsonObject WorktreeAdd(App app, JsonNode b)
    {
        var root = app.Root;
        var path = b.S("path").Trim();
        var branch = b.S("branch").Trim();
        if (path.Length == 0) throw new UserError("path required");
        var target = Path.IsPathRooted(path) ? path : Path.Combine(Path.GetDirectoryName(root) ?? root, path);
        var args = new List<string> { "worktree", "add" };
        var bas = b.S("base");
        if (b.B("newBranch"))
        {
            args.AddRange(["-b", Git.CheckedRef(branch), target]);
            if (bas.Length > 0) args.Add(Git.CheckedRef(bas));
        }
        else
        {
            args.Add(target);
            if (branch.Length > 0) args.Add(Git.CheckedRef(branch));
        }
        var o = Git.Run(root, args);
        if (o.Code != 0) throw new UserError(o.Stderr);
        return new JsonObject { ["path"] = Paths.Canonical(target), ["output"] = o.Stdout + o.Stderr };
    }

    static JsonObject WorktreeRemove(App app, JsonNode b)
    {
        var p = b.S("path");
        if (!Directory.Exists(p)) throw new UserError($"not a directory: {p}");
        if (Paths.Canonical(p) == app.Root) throw new UserError("switch to another worktree before removing this one");
        var args = new List<string> { "worktree", "remove" };
        if (b.B("force")) args.Add("--force");
        args.Add(p);
        var o = Git.Run(app.Root, args);
        if (o.Code != 0) throw new UserError(o.Stderr.Trim());
        return new JsonObject { ["output"] = o.Stdout };
    }

    // ---------------------------------------------------------------- folder picker

    static bool IsRepo(string p) => Path.Exists(Path.Combine(p, ".git"));

    static JsonObject Browse(string path, bool hidden)
    {
        var dir = string.IsNullOrWhiteSpace(path) ? Util.HomeDir() : path.Trim();
        if (!Directory.Exists(dir)) throw new UserError($"not a directory: {dir}");
        dir = Paths.Canonical(dir);
        var entries = new List<(string Name, bool Repo)>();
        try
        {
            foreach (var d in Directory.EnumerateDirectories(dir))
            {
                var name = Path.GetFileName(d);
                if (!hidden && name.StartsWith('.')) continue;
                entries.Add((name, IsRepo(d)));
            }
        }
        catch { /* unreadable */ }
        var list = new JsonArray(entries.OrderBy(e => e.Name.ToLowerInvariant(), StringComparer.Ordinal)
            .Select(e => (JsonNode)new JsonObject { ["name"] = e.Name, ["path"] = Path.Combine(dir, e.Name), ["repo"] = e.Repo }).ToArray());
        var roots = OperatingSystem.IsWindows()
            ? J.StrArr(DriveInfo.GetDrives().Select(d => d.Name))
            : J.StrArr(["/"]);
        return new JsonObject
        {
            ["path"] = dir, ["parent"] = Path.GetDirectoryName(dir), ["home"] = Util.HomeDir(),
            ["repo"] = IsRepo(dir), ["entries"] = list, ["roots"] = roots,
        };
    }

    static JsonArray Recent(App app)
    {
        var cur = app.Home;
        return new JsonArray(app.Recent().Select(p => (JsonNode)new JsonObject
        {
            ["path"] = p, ["name"] = Path.GetFileName(p.TrimEnd('/', '\\')) is { Length: > 0 } n ? n : p,
            ["exists"] = Directory.Exists(p), ["current"] = p == cur,
        }).ToArray());
    }

    // ---------------------------------------------------------------- files

    static JsonArray FsList(App app, string rel)
    {
        var dir = app.Resolve(rel);
        if (!Directory.Exists(dir)) throw new UserError($"not a directory: {rel}");
        var entries = new List<(bool Dir, string Name)>();
        foreach (var e in new DirectoryInfo(dir).EnumerateFileSystemInfos())
        {
            if (e.Name == ".git") continue;
            bool isDir = e is DirectoryInfo;
            entries.Add((isDir, e.Name));
        }
        entries = entries.OrderByDescending(e => e.Dir).ThenBy(e => e.Name.ToLowerInvariant(), StringComparer.Ordinal).ToList();
        var prefix = rel.Trim('/').Length == 0 ? "" : rel.Trim('/') + "/";
        // mark git-ignored entries (one git call per listing)
        var ignored = new HashSet<string>();
        if (entries.Count > 0)
        {
            var input = string.Concat(entries.Select(e => prefix + e.Name + "\0"));
            var o = Git.Run(app.Root, ["check-ignore", "-z", "--stdin"], stdin: input);
            foreach (var p in o.Stdout.Split('\0', StringSplitOptions.RemoveEmptyEntries)) ignored.Add(p);
        }
        return new JsonArray(entries.Select(e =>
        {
            var p = prefix + e.Name;
            return (JsonNode)new JsonObject { ["name"] = e.Name, ["dir"] = e.Dir, ["ignored"] = ignored.Contains(p), ["path"] = p };
        }).ToArray());
    }

    static JsonObject FsRead(App app, string rel)
    {
        var p = app.Resolve(rel);
        if (Directory.Exists(p)) throw new UserError("is a directory");
        if (!File.Exists(p)) throw new UserError($"not found: {rel}");
        var len = new FileInfo(p).Length;
        if (len > 20 * 1024 * 1024) return new JsonObject { ["path"] = rel, ["tooLarge"] = true, ["size"] = len };
        var bytes = File.ReadAllBytes(p);
        if (bytes.Take(8000).Contains((byte)0))
            return new JsonObject { ["path"] = rel, ["binary"] = true, ["size"] = len, ["mtime"] = Util.MtimeMs(p) };
        return new JsonObject { ["path"] = rel, ["content"] = Encoding.UTF8.GetString(bytes), ["size"] = len, ["mtime"] = Util.MtimeMs(p) };
    }

    static JsonObject FsWrite(App app, JsonNode b)
    {
        var p = app.Resolve(b.S("path"));
        Directory.CreateDirectory(Path.GetDirectoryName(p)!);
        File.WriteAllText(p, b.S("content"), new UTF8Encoding(false));
        app.Emit(new JsonObject { ["type"] = "fs", ["path"] = b.S("path") });
        return new JsonObject { ["ok"] = true, ["mtime"] = Util.MtimeMs(p) };
    }

    static JsonObject FsCreate(App app, JsonNode b)
    {
        var p = app.Resolve(b.S("path"));
        if (Path.Exists(p)) throw new UserError("already exists");
        if (b.B("dir")) Directory.CreateDirectory(p);
        else
        {
            Directory.CreateDirectory(Path.GetDirectoryName(p)!);
            File.WriteAllText(p, "");
        }
        app.Emit(new JsonObject { ["type"] = "fs" });
        return Ok();
    }

    static JsonObject FsDelete(App app, JsonNode b)
    {
        var rel = b.S("path");
        if (rel.Trim('/', '.').Length == 0) throw new UserError("refusing to delete the project root");
        var p = app.Resolve(rel);
        if (Directory.Exists(p)) Directory.Delete(p, true); else File.Delete(p);
        app.Emit(new JsonObject { ["type"] = "fs" });
        return Ok();
    }

    static JsonObject FsRename(App app, JsonNode b)
    {
        var from = app.Resolve(b.S("from"));
        var to = app.Resolve(b.S("to"));
        if (Path.Exists(to)) throw new UserError("target exists");
        Directory.CreateDirectory(Path.GetDirectoryName(to)!);
        if (Directory.Exists(from)) Directory.Move(from, to); else File.Move(from, to);
        app.Emit(new JsonObject { ["type"] = "fs" });
        return Ok();
    }

    static JsonArray FsFiles(App app)
    {
        var root = app.Root;
        var o = Git.Run(root, "ls-files", "-co", "--exclude-standard", "-z");
        if (o.Code == 0) return J.StrArr(o.Stdout.Split('\0', StringSplitOptions.RemoveEmptyEntries).Take(100_000));
        var files = new List<string>();
        var stack = new Stack<string>([root]);
        while (stack.Count > 0 && files.Count < 100_000)
        {
            var d = stack.Pop();
            try
            {
                foreach (var e in new DirectoryInfo(d).EnumerateFileSystemInfos())
                {
                    if (e.Name is ".git" or "node_modules" or "target" or "bin" or "obj" or ".agentdesk") continue;
                    if (e is DirectoryInfo) stack.Push(e.FullName);
                    else files.Add(app.Rel(e.FullName));
                }
            }
            catch { }
        }
        return J.StrArr(files);
    }

    static JsonArray FsSearch(App app, string q, bool matchCase)
    {
        if (q.Length == 0) return [];
        var args = new List<string> { "grep", "-n", "-I", "--no-color", "-F", "--untracked", "-e", q };
        if (!matchCase) args.Insert(1, "-i");
        var o = Git.Run(app.Root, args);
        var output = new JsonArray();
        foreach (var l in o.Stdout.Split('\n').Where(l => l.Length > 0).Take(2000))
        {
            var parts = l.Split(':', 3);
            if (parts.Length < 3) continue;
            output.Add(new JsonObject { ["path"] = parts[0], ["line"] = long.TryParse(parts[1], out var n) ? n : 0, ["text"] = Util.Head(parts[2], 300) });
        }
        return output;
    }

    // ---------------------------------------------------------------- git

    static JsonObject GitDiff(App app, Func<string, string> q)
    {
        var path = q("path");
        if (path.Length > 0) app.Resolve(path);
        var bas = q("base");
        if (bas.Length > 0) Git.CheckedRef(bas);
        var ctx = int.TryParse(q("context"), out var c) ? c : 3;
        return new JsonObject { ["diff"] = Git.Diff(app.Root, q("mode"), path, bas, q("untracked") == "1", ctx) };
    }

    static JsonObject GitShow(App app, string r, string path)
    {
        Git.CheckedRef(r);
        app.Resolve(path);
        var o = Git.Run(app.Root, "show", $"{r}:{path}");
        return o.Code != 0 ? new JsonObject { ["content"] = "", ["missing"] = true } : new JsonObject { ["content"] = o.Stdout };
    }

    static JsonObject GitCommitShow(App app, string hash)
    {
        Git.CheckedRef(hash);
        var root = app.Root;
        var meta = Git.Ok(root, "show", "-s", "--format=%H%n%an <%ae>%n%ad%n%D%n%P%n%B", hash).Split('\n');
        var diff = Git.Ok(root, "show", "--format=", "-M", "--no-color", "--no-ext-diff", hash);
        string L(int i) => i < meta.Length ? meta[i] : "";
        return new JsonObject
        {
            ["hash"] = L(0), ["author"] = L(1), ["date"] = L(2), ["refs"] = L(3), ["parents"] = L(4),
            ["message"] = string.Join("\n", meta.Skip(5)), ["diff"] = diff,
        };
    }

    static JsonObject AfterGit(App app, GitOut o)
    {
        app.Emit(new JsonObject { ["type"] = "git" });
        if (o.Code != 0)
        {
            var msg = o.Stderr.Trim() + (o.Stdout.Trim().Length > 0 ? "\n" + o.Stdout.Trim() : "");
            throw new UserError(msg.Trim().Length == 0 ? $"git exited with {o.Code}" : msg);
        }
        return Git.OutJson(o);
    }

    static JsonObject GitPaths(App app, JsonNode b, string[] prefix)
    {
        var paths = b["paths"].StrList();
        var args = prefix.ToList();
        if (paths.Count == 0) args.Add("."); else args.AddRange(paths);
        return AfterGit(app, Git.Run(app.Root, args));
    }

    static JsonObject GitUnstage(App app, JsonNode b) =>
        Git.Run(app.Root, "rev-parse", "--verify", "-q", "HEAD").Code == 0
            ? GitPaths(app, b, ["reset", "-q", "HEAD", "--"])
            : GitPaths(app, b, ["rm", "--cached", "-r", "-q", "--"]);

    static JsonObject GitDiscard(App app, JsonNode b)
    {
        var tracked = b["paths"].StrList();
        foreach (var u in b["untracked"].StrList())
        {
            var p = app.Resolve(u);
            try { if (Directory.Exists(p)) Directory.Delete(p, true); else File.Delete(p); } catch { }
        }
        if (tracked.Count == 0)
        {
            app.Emit(new JsonObject { ["type"] = "git" });
            return Ok();
        }
        return AfterGit(app, Git.Run(app.Root, new[] { "checkout", "--" }.Concat(tracked)));
    }

    static JsonObject GitCommit(App app, JsonNode b)
    {
        var msg = b.S("message");
        var amend = b.B("amend");
        if (msg.Trim().Length == 0 && !amend) throw new UserError("commit message required");
        var args = new List<string> { "commit" };
        if (b.B("all")) args.Add("-a");
        if (amend) args.Add("--amend");
        if (b.B("noVerify")) args.Add("--no-verify");
        if (msg.Trim().Length == 0) args.Add("--no-edit"); else args.AddRange(["-m", msg]);
        return AfterGit(app, Git.Run(app.Root, args));
    }

    static JsonObject GitBranchCreate(App app, JsonNode b)
    {
        var name = Git.CheckedRef(b.S("name"));
        var start = b.S("start");
        if (start.Length > 0) Git.CheckedRef(start);
        var args = b.B("checkout", true) ? new List<string> { "checkout", "-b", name } : new List<string> { "branch", name };
        if (start.Length > 0) args.Add(start);
        return AfterGit(app, Git.Run(app.Root, args));
    }

    static JsonObject GitBranchDelete(App app, JsonNode b)
    {
        var name = Git.CheckedRef(b.S("name"));
        if (b.B("remote"))
        {
            int k = name.IndexOf('/');
            if (k < 0) throw new UserError("expected remote/branch");
            return AfterGit(app, Git.Run(app.Root, "push", name[..k], "--delete", name[(k + 1)..]));
        }
        return AfterGit(app, Git.Run(app.Root, "branch", b.B("force") ? "-D" : "-d", name));
    }

    static JsonObject GitMerge(App app, JsonNode b)
    {
        var r = Git.CheckedRef(b.S("ref"));
        var mode = b.S("mode");
        var args = new List<string> { "merge" };
        switch (mode)
        {
            case "no-ff": args.Add("--no-ff"); break;
            case "ff-only": args.Add("--ff-only"); break;
            case "squash": args.Add("--squash"); break;
        }
        var msg = b.S("message");
        if (msg.Length > 0 && mode != "squash") args.AddRange(["-m", msg]);
        args.Add(r);
        var res = AfterGit(app, Git.Run(app.Root, args));
        if (mode == "squash")
        {
            var gd = Git.GitDir(app.Root);
            var sq = gd != null ? Path.Combine(gd, "SQUASH_MSG") : null;
            res["squashMessage"] = sq != null && File.Exists(sq) ? File.ReadAllText(sq) : "";
        }
        return res;
    }

    static JsonObject GitRebase(App app, JsonNode b)
    {
        var onto = Git.CheckedRef(b.S("onto"));
        var root = app.Root;
        var todo = b["todo"].Items().ToList();
        if (todo.Count == 0)
        {
            var a = new List<string> { "rebase" };
            if (b.B("autostash")) a.Add("--autostash");
            a.Add(onto);
            return AfterGit(app, Git.Run(root, a));
        }
        var dir = Path.Combine(app.Data, "tmp", "rebase-" + Util.ShortId());
        Directory.CreateDirectory(dir);
        var text = new StringBuilder();
        for (int i = 0; i < todo.Count; i++)
        {
            var t = todo[i];
            var hash = t.S("hash");
            if (hash.Length == 0 || !hash.All(Uri.IsHexDigit)) throw new UserError($"invalid commit hash '{hash}'");
            var action = t.S("action");
            if (i == 0 && action is "squash" or "fixup") throw new UserError("the first commit cannot be squashed/fixed up");
            switch (action)
            {
                case "pick": case "squash": case "fixup": case "drop":
                    text.Append($"{action} {hash}\n");
                    break;
                case "reword":
                    var mf = Path.Combine(dir, $"msg-{i}.txt");
                    File.WriteAllText(mf, t.S("message"));
                    text.Append($"pick {hash}\nexec git commit --amend --no-verify -F {Util.ShPath(mf)}\n");
                    break;
                default: throw new UserError($"unknown rebase action '{action}'");
            }
        }
        var todoFile = Path.Combine(dir, "todo.txt");
        File.WriteAllText(todoFile, text.ToString());
        // git runs GIT_SEQUENCE_EDITOR through a POSIX shell (also with Git for Windows)
        var editor = string.Join(" ", Self.Prefix().Select(Util.ShPath)) + " --write-todo " + Util.ShPath(todoFile);
        var args = new List<string> { "rebase", "-i" };
        if (b.B("autostash")) args.Add("--autostash");
        args.Add(onto);
        return AfterGit(app, Git.Run(root, args, new Dictionary<string, string> { ["GIT_SEQUENCE_EDITOR"] = editor }));
    }

    static JsonObject GitOp(App app, JsonNode b)
    {
        var kind = b.S("kind") switch
        {
            "rebasing" or "rebase" => "rebase",
            "merging" or "merge" => "merge",
            "cherry-picking" or "cherry-pick" => "cherry-pick",
            "reverting" or "revert" => "revert",
            var k => throw new UserError($"unknown operation {k}"),
        };
        var op = b.S("op") switch
        {
            "continue" => "--continue",
            "abort" => "--abort",
            "skip" => "--skip",
            var o => throw new UserError($"unknown op {o}"),
        };
        return AfterGit(app, Git.Run(app.Root, kind, op));
    }

    static JsonObject GitRemote(App app, JsonNode b)
    {
        var root = app.Root;
        bool hasUp = Git.Run(root, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}").Code == 0;
        var remote = b.S("remote").Length == 0 ? "origin" : Git.CheckedRef(b.S("remote"));
        var argv = new List<string> { "git" };
        void Push(params string[] extra)
        {
            argv.Add("push");
            argv.AddRange(extra);
            if (!hasUp) argv.AddRange(["-u", remote, "HEAD"]);
        }
        switch (b.S("op"))
        {
            case "fetch": argv.AddRange(["fetch", "--all", "--prune"]); break;
            case "pull": argv.Add("pull"); break;
            case "pull-rebase": argv.AddRange(["pull", "--rebase"]); break;
            case "push": Push(); break;
            case "force-with-lease": Push("--force-with-lease"); break;
            case "force": Push("--force"); break;
            default: throw new UserError($"unknown remote op {b.S("op")}");
        }
        return app.SpawnPlain($"git {b.S("op")}", "git", argv, Dim(b, "cols", 120), Dim(b, "rows", 24)).Info();
    }

    static JsonObject GitCompare(App app, Func<string, string> q)
    {
        var root = app.Root;
        var from = q("from").Length == 0 ? Git.DefaultBase(root, app.Settings().S("baseBranch")) : Git.CheckedRef(q("from"));
        var to = q("to");
        if (to.Length > 0) Git.CheckedRef(to);
        if (Git.Run(root, "rev-parse", "--verify", "-q", from).Code != 0) throw new UserError($"unknown ref '{from}'");
        if (to.Length > 0 && Git.Run(root, "rev-parse", "--verify", "-q", to).Code != 0) throw new UserError($"unknown ref '{to}'");
        return Git.Compare(root, from, to, q("dots") == "2" ? 2 : 3);
    }

    // ---------------------------------------------------------------- sessions & comments

    static JsonArray SessionsList(App app) => new(app.Store.List().Select(s =>
    {
        var comments = s["comments"].Items().ToList();
        return (JsonNode)new JsonObject
        {
            ["id"] = s.S("id"), ["kind"] = s.S("kind"), ["title"] = s.S("title"), ["status"] = s.S("status"),
            ["created"] = s.S("created"), ["updated"] = s.S("updated"), ["branch"] = s.S("branch"),
            ["rounds"] = s["rounds"].Items().Count(), ["comments"] = comments.Count,
            ["open"] = comments.Count(c => c.S("status") is "open" or "pending"),
        };
    }).ToArray());

    static JsonObject SessionGet(App app, string id)
    {
        var s = app.Store.Load(id);
        // annotate rounds with whether their terminal is still alive in this process
        foreach (var r in s["rounds"].Items().OfType<JsonObject>())
            r["termAlive"] = app.Terms.Get(r.S("termId")) is { ExitCode: null };
        s["events"] = app.Store.Events(id);
        return s;
    }

    /// {from, to, dots} from the client; null when absent. Empty `to` = working tree.
    static JsonObject? ParseCompare(JsonNode? c)
    {
        if (c is not JsonObject || c.S("from").Trim().Length == 0) return null;
        var from = Git.CheckedRef(c.S("from").Trim());
        var to = c.S("to").Trim();
        if (to.Length > 0) Git.CheckedRef(to);
        return new JsonObject { ["from"] = from, ["to"] = to, ["dots"] = c.L("dots") == 2 ? 2 : 3 };
    }

    static JsonObject SessionNew(App app, JsonNode b)
    {
        var kind = b.S("kind");
        if (kind is not ("review" or "implement" or "adapt")) throw new UserError("kind must be review, implement or adapt");
        var root = app.Root;
        var bas = b.S("base");
        if (bas.Length > 0) Git.CheckedRef(bas);
        var title = b.S("title").Trim();
        if (title.Length == 0)
            title = kind switch
            {
                "adapt" => $"Adapt steering {Util.Now()[..10]}",
                "implement" => b.S("details").Split('\n')[0] is { Length: > 0 } d ? (d.Length > 80 ? d[..80] + "…" : d) : "Implementation",
                _ => $"Review {Git.CurrentBranch(root)}",
            };
        var compare = ParseCompare(b["compare"]);
        var extra = new JsonObject
        {
            ["base"] = compare != null ? compare.S("from") : bas, ["details"] = b.S("details"), ["compare"] = compare,
            ["branch"] = Git.CurrentBranch(root), ["worktree"] = root, ["head"] = Git.Run(root, "rev-parse", "HEAD").Stdout.Trim(),
        };
        // a worktree made for this review (by /api/review/worktree): offered for removal when the session is closed
        if (b.S("ownWorktree") is { Length: > 0 } own)
        {
            var canon = Paths.Canonical(own);
            if (canon == app.Home || !Git.Worktrees(root).Any(w => w?.S("path") == canon)) throw new UserError("ownWorktree must be another worktree of this repository");
            extra["ownWorktree"] = canon;
        }
        var s = app.Store.Create(kind, title, extra);
        if (kind != "adapt" || b.B("activate")) app.Store.SetState("activeSession", s.S("id"));
        app.Emit(new JsonObject { ["type"] = "session", ["id"] = s.S("id") });
        return s;
    }

    /// Replace session.json with text edited by the user (to strip failed rounds, noise, …).
    static JsonObject SessionRawSave(App app, JsonNode b)
    {
        var id = b.S("id");
        JsonNode? parsed;
        try { parsed = J.Parse(b.S("text")); }
        catch (Exception e) { throw new UserError($"Not valid JSON: {e.Message}"); }
        if (parsed is not JsonObject s) throw new UserError("The session file must be a JSON object.");
        if (s.S("id") != id) throw new UserError($"\"id\" must stay \"{id}\".");
        foreach (var k in new[] { "rounds", "comments" })
            if (s[k] is not null and not JsonArray) throw new UserError($"\"{k}\" must be an array.");
        foreach (var r in s["rounds"].Items())
            if (r is not JsonObject || r.L("n") <= 0) throw new UserError("Every round needs a positive \"n\".");
        lock (app.Lock)
        {
            app.Store.Load(id); // must exist
            app.Store.Save(s);
        }
        app.Store.Event(id, new JsonObject { ["type"] = "session-edited" });
        app.Emit(new JsonObject { ["type"] = "session", ["id"] = id });
        return Ok();
    }

    /// Remove a round: its entry, its files (prompt, command, log, response) and the agent findings it
    /// produced that were never triaged. Refused while its terminal still runs.
    static JsonObject RoundDelete(App app, JsonNode b)
    {
        var id = b.S("id");
        var n = b.L("n");
        var removedFindings = 0;
        app.ModifySession(id, s =>
        {
            var round = s["rounds"].Items().OfType<JsonObject>().FirstOrDefault(r => r.L("n") == n) ?? throw new UserError($"round {n} not found");
            if (app.Terms.Get(round.S("termId")) is { ExitCode: null }) throw new UserError("This round's terminal is still running. Stop it first.");
            s.Arr("rounds").Remove(round);
            var cs = s.Arr("comments");
            foreach (var c in cs.Where(c => c.S("author") == "agent" && c.L("round") == n && c.S("status") == "pending").ToList()) { cs.Remove(c); removedFindings++; }
            foreach (var c in cs.OfType<JsonObject>())
            {
                if (c["sentInRounds"] is JsonArray sent) foreach (var x in sent.Where(x => x.L() == n).ToList()) sent.Remove(x);
                if (c["replies"] is JsonArray reps) foreach (var r in reps.Where(r => r.S("author") == "agent" && r.L("round") == n).ToList()) reps.Remove(r);
            }
        });
        var dir = app.Store.SessionDir(id);
        foreach (var f in Directory.GetFiles(dir, $"round-{n}.*")) try { File.Delete(f); } catch { }
        app.Store.Event(id, new JsonObject { ["type"] = "round-deleted", ["round"] = n, ["findings"] = removedFindings });
        return new JsonObject { ["ok"] = true, ["findings"] = removedFindings };
    }

    static JsonObject SessionUpdate(App app, JsonNode b)
    {
        var id = b.S("id");
        var changes = new JsonObject();
        app.ModifySession(id, s =>
        {
            foreach (var k in new[] { "title", "base", "status", "details" })
                if (b[k].IsStr())
                {
                    var v = b.S(k);
                    if (k == "base" && v.Length > 0) Git.CheckedRef(v);
                    s[k] = v;
                    changes[k] = v;
                }
            // files marked as reviewed: path -> content fingerprint at the time of marking
            if (b["reviewed"] is JsonArray rv)
            {
                var map = s["reviewed"] as JsonObject ?? new JsonObject();
                foreach (var e in rv)
                {
                    var p = e.S("path");
                    if (p.Length == 0) continue;
                    app.Resolve(p);
                    map[p] = e.S("fp");
                }
                s["reviewed"] = map;
                changes["reviewed"] = rv.Count;
            }
            if (b["unreviewed"] is JsonArray un && s["reviewed"] is JsonObject rmap)
            {
                foreach (var p in un.StrList()) rmap.Remove(p);
                changes["unreviewed"] = un.Count;
            }
            if (b["compare"] is JsonObject || b.B("resetCompare"))
            {
                var c = b.B("resetCompare") ? null : ParseCompare(b["compare"]);
                if (c != null) s["base"] = c.S("from");
                s["compare"] = c?.DeepClone();
                changes["compare"] = c;
            }
        });
        app.Store.Event(id, new JsonObject { ["type"] = "session-updated", ["changes"] = changes });
        return Ok();
    }

    static JsonObject CommentAdd(App app, JsonNode b)
    {
        var sid = b.S("sessionId");
        var file = b.S("file");
        if (file.Length > 0) app.Resolve(file);
        if (b.S("text").Trim().Length == 0) throw new UserError("comment text required");
        // comments made in a compare view are on another ref's version of the file
        bool sideOld = b.S("side") == "old";
        var r = b.S("ref").Trim();
        if (r.Length > 0) Git.CheckedRef(r);
        var snippet = Util.Head(b.S("snippet"), 4000);
        var line = b.L("line");
        var snapRef = sideOld ? b.S("oldRef").Trim() : r;
        if (snapRef.Length > 0 && file.Length > 0 && line > 0 && Git.ValidRef(snapRef))
        {
            var snapFile = sideOld && b.S("oldFile").Length > 0 ? b.S("oldFile") : file;
            var o = Git.Run(app.Root, "show", $"{snapRef}:{snapFile}");
            if (o.Code == 0) snippet = Prompt.SnippetFromText(o.Stdout, line, b.L("endLine"));
        }
        var c = new JsonObject
        {
            ["id"] = Util.ShortId(), ["author"] = "user", ["file"] = file, ["line"] = line, ["endLine"] = b.L("endLine"),
            ["side"] = sideOld ? "old" : "new", ["ref"] = r, ["text"] = b.S("text"), ["snippet"] = snippet,
            ["status"] = "open", ["created"] = Util.Now(),
        };
        app.ModifySession(sid, s =>
        {
            c["round"] = Store.NextRound(s);
            s.Arr("comments").Add(c.DeepClone());
            Store.Unreview(s, file);
        });
        app.Store.Event(sid, new JsonObject { ["type"] = "comment-added", ["comment"] = c.DeepClone() });
        return c;
    }

    static JsonObject CommentUpdate(App app, JsonNode b)
    {
        var sid = b.S("sessionId");
        var cid = b.S("id");
        var ev = new JsonObject { ["type"] = "comment-updated", ["id"] = cid };
        app.ModifySession(sid, s =>
        {
            var c = s["comments"].Items().OfType<JsonObject>().FirstOrDefault(x => x.S("id") == cid) ?? throw new UserError("comment not found");
            var now = Util.Now();
            if (b["status"].IsStr())
            {
                var st = b.S("status");
                if (st is not ("open" or "pending" or "accepted" or "rejected" or "resolved")) throw new UserError("invalid status");
                var old = c.S("status");
                c.Arr("history").Add(new JsonObject { ["at"] = now, ["status"] = st, ["from"] = old });
                c["status"] = st;
                ev["status"] = st;
                ev["from"] = old;
            }
            if (b["text"].IsStr())
            {
                var old = c.S("text");
                c.Arr("history").Add(new JsonObject { ["at"] = now, ["text"] = old });
                c["text"] = b.S("text");
                ev["text"] = b.S("text");
                ev["previousText"] = old;
            }
            if (b["reply"].IsStr())
            {
                c.Arr("replies").Add(new JsonObject { ["author"] = "user", ["text"] = b.S("reply"), ["at"] = now });
                ev["reply"] = b.S("reply");
            }
            c["updated"] = now;
        });
        app.Store.Event(sid, ev);
        return Ok();
    }

    static JsonObject CommentDelete(App app, JsonNode b)
    {
        var sid = b.S("sessionId");
        var cid = b.S("id");
        JsonNode? removed = null;
        app.ModifySession(sid, s =>
        {
            var cs = s.Arr("comments");
            var c = cs.FirstOrDefault(x => x.S("id") == cid);
            if (c != null) { cs.Remove(c); removed = c; }
        });
        app.Store.Event(sid, new JsonObject { ["type"] = "comment-deleted", ["comment"] = removed });
        return Ok();
    }

    // ---------------------------------------------------------------- merge requests

    static JsonObject ForgeList(App app)
    {
        var f = Forge.For(app.Root, app.Settings());
        var info = f.Info();
        info["branch"] = Git.CurrentBranch(app.Root);
        info["items"] = f.List();
        return info;
    }

    static bool HasRef(string root, string full) => Git.Run(root, "show-ref", "--verify", "--quiet", full).Code == 0;

    /// Get a worktree ready for a review, so your own checkout and its uncommitted changes stay untouched:
    /// for merge request `mr` (fetched; its source branch, or mr-<id> when the source is in a fork) or for a local or remote `branch`.
    /// Reuses the worktree that already has the branch checked out; otherwise adds one in <repo>.reviews/ next to the repository.
    static JsonObject ReviewWorktree(App app, JsonNode b)
    {
        var root = app.Root;
        var warn = new List<string>();
        string branch, name, bas = "";
        string? track = null, start = null, ffTo = null;
        JsonObject? mrOut = null;
        var id = b.L("mr");
        if (id > 0)
        {
            var f = Forge.For(root, app.Settings());
            var mr = f.Get(id);
            string remote = f.Remote.Name, source = Git.CheckedRef(mr.S("source")), target = Git.CheckedRef(mr.S("target")), head = mr.S("headSha");
            string Sha(string rev) => Git.Run(root, "rev-parse", "--verify", "-q", rev + "^{commit}").Stdout.Trim();
            bool AtHead(string rev) => head.Length == 0 || Sha(rev) is { Length: > 0 } x && (x.StartsWith(head) || head.StartsWith(x));
            GitOut Fetch(string refspec) => Git.Run(root, "fetch", "--no-tags", remote, refspec);
            var t = Fetch($"+refs/heads/{target}:refs/remotes/{remote}/{target}");
            if (t.Code != 0) throw new UserError($"Could not fetch {target} from {remote}:\n{t.Stderr.Trim()}");
            bas = $"{remote}/{target}";
            var gotSource = Fetch($"+refs/heads/{source}:refs/remotes/{remote}/{source}").Code == 0;
            if (gotSource && AtHead($"refs/remotes/{remote}/{source}")) { branch = source; track = ffTo = $"{remote}/{source}"; }
            else
            {
                // the source lives in a fork (or its branch moved on): use the forge's ref for the merge request head
                var mrRef = Fetch(f.HeadRef(id));
                if (mrRef.Code == 0) { branch = $"mr-{id}"; start = ffTo = Sha("FETCH_HEAD"); }
                else if (gotSource)
                {
                    branch = source; track = ffTo = $"{remote}/{source}";
                    warn.Add($"{remote}/{source} is not at the merge request's head commit ({head[..Math.Min(head.Length, 10)]}); reviewing it as it is.");
                }
                else throw new UserError($"Could not fetch the source branch {source} or {f.HeadRef(id)} from {remote}:\n{mrRef.Stderr.Trim()}");
            }
            name = $"mr-{id}";
            mrOut = new JsonObject { ["id"] = id, ["title"] = mr.S("title"), ["source"] = source, ["target"] = target };
        }
        else
        {
            var want = Git.CheckedRef(b.S("branch").Trim());
            branch = want;
            if (!HasRef(root, $"refs/heads/{want}"))
            {
                var remotes = Git.Ok(root, "remote").Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
                var slash = want.IndexOf('/');
                if (slash > 0 && remotes.Contains(want[..slash]) && HasRef(root, $"refs/remotes/{want}")) { branch = want[(slash + 1)..]; track = want; }
                else track = remotes.Select(r => $"{r}/{want}").FirstOrDefault(r => HasRef(root, $"refs/remotes/{r}"))
                    ?? throw new UserError($"There is no branch '{want}'.");
            }
            name = branch.Replace('/', '-');
        }
        Git.CheckedRef(branch);

        var created = false;
        string path;
        if (Git.Worktrees(root).FirstOrDefault(w => w?.S("branch") == branch) is { } at) path = at.S("path");
        else
        {
            var home = app.Home;
            path = Path.Combine(Path.GetDirectoryName(home) ?? home, Path.GetFileName(home) + ".reviews", name);
            if (Path.Exists(path)) path += "-" + Guid.NewGuid().ToString("N")[..6];
            var args = HasRef(root, $"refs/heads/{branch}") ? new List<string> { "worktree", "add", path, branch }
                : track != null ? ["worktree", "add", "--track", "-b", branch, path, track]
                : ["worktree", "add", "-b", branch, path, start ?? "HEAD"];
            var o = Git.Run(root, args);
            if (o.Code != 0) throw new UserError($"Could not add a worktree for {branch}:\n{(o.Stderr + o.Stdout).Trim()}");
            created = true;
        }
        if (ffTo != null && Git.Run(path, "merge", "--ff-only", "-q", ffTo).Code != 0)
            warn.Add($"{branch} in {path} has commits or changes that are not in the merge request; it was left as it is.");
        app.Emit(new JsonObject { ["type"] = "git" });
        return new JsonObject
        {
            ["path"] = Paths.Canonical(path), ["branch"] = branch, ["base"] = bas, ["created"] = created,
            ["warning"] = string.Join("\n", warn), ["mr"] = mrOut,
        };
    }

    /// Remove the worktree a review session created (the branch is kept). With uncommitted changes and no `force`, returns the changes instead.
    static JsonObject ReviewWorktreeRemove(App app, JsonNode b)
    {
        var sid = b.S("sessionId");
        var wt = app.Store.Load(sid).S("ownWorktree");
        if (wt.Length == 0) throw new UserError("This session did not create a worktree.");
        if (Directory.Exists(wt))
        {
            var changes = Git.Run(wt, "status", "--porcelain").Stdout.Split('\n', StringSplitOptions.RemoveEmptyEntries);
            if (changes.Length > 0 && !b.B("force"))
                return new JsonObject { ["dirty"] = true, ["changes"] = new JsonArray(changes.Take(50).Select(c => (JsonNode?)c).ToArray()) };
            if (Paths.Canonical(wt) == app.Root)
            {
                app.Root = app.Home;
                app.Emit(new JsonObject { ["type"] = "root", ["root"] = app.Home });
            }
            var args = new List<string> { "worktree", "remove" };
            if (changes.Length > 0) args.Add("--force");
            args.Add(wt);
            var o = Git.Run(app.Home, args);
            if (o.Code != 0) throw new UserError($"Could not remove the worktree {wt}:\n{o.Stderr.Trim()}");
        }
        else Git.Run(app.Home, "worktree", "prune");
        app.ModifySession(sid, s => { s.Remove("ownWorktree"); s["worktreeRemoved"] = Util.Now(); });
        app.Store.Event(sid, new JsonObject { ["type"] = "worktree-removed", ["path"] = wt });
        app.Emit(new JsonObject { ["type"] = "git" });
        return new JsonObject { ["removed"] = wt };
    }

    /// Link the session to merge request `id` (0 / empty = unlink).
    static JsonObject ForgeLink(App app, JsonNode b)
    {
        var sid = b.S("sessionId");
        var id = b.L("id");
        JsonObject? mr = null;
        if (id > 0)
        {
            var f = Forge.For(app.Root, app.Settings());
            mr = f.Get(id);
            foreach (var k in new[] { "headSha", "baseSha", "startSha", "draft", "updated" }) mr.Remove(k);
            mr["kind"] = f.Kind;
            mr["host"] = f.Remote.Host;
            mr["project"] = f.Remote.Project;
            mr["key"] = $"{f.Kind}:{f.Remote.Host}/{f.Remote.Project}!{id}";
            mr["linked"] = Util.Now();
        }
        else if (b.S("id").Length > 0 && b.S("id") != "0") throw new UserError("merge request id must be a number");
        app.ModifySession(sid, s => { if (mr == null) s.Remove("mr"); else s["mr"] = mr.DeepClone(); });
        app.Store.Event(sid, new JsonObject { ["type"] = mr == null ? "mr-unlinked" : "mr-linked", ["mr"] = mr?.DeepClone() });
        return new JsonObject { ["mr"] = mr };
    }

    /// Post comments to the linked merge request: `ids`, or (without ids) every accepted finding not pushed yet.
    static readonly System.Collections.Concurrent.ConcurrentDictionary<string, byte> forgePushing = new();

    /** One push per session at a time, so a double click or a second tab cannot post the same comments twice. */
    static JsonObject ForgePush(App app, JsonNode b)
    {
        var sid = b.S("sessionId");
        if (!forgePushing.TryAdd(sid, 0)) throw new UserError("A push to the merge request is already running for this review.");
        try { return ForgePushOnce(app, b, sid); }
        finally { forgePushing.TryRemove(sid, out _); }
    }

    static JsonObject ForgePushOnce(App app, JsonNode b, string sid)
    {
        var s = app.Store.Load(sid);
        var link = s["mr"] as JsonObject ?? throw new UserError("Link a merge request to this session first.");
        var key = link.S("key");
        var ids = b["ids"].StrList();
        var all = s["comments"].Items().OfType<JsonObject>().ToList();
        var pick = ids.Count > 0
            ? all.Where(c => ids.Contains(c.S("id")) && c["pushed"].S("key") != key).ToList()
            : all.Where(c => c.S("status") == "accepted" && c["pushed"].S("key") != key).ToList();
        if (pick.Count == 0) throw new UserError(ids.Count > 0 ? "Already posted to this merge request (or comment not found)." : "No accepted comments left to push.");
        var f = Forge.For(app.Root, app.Settings());
        if (link.S("kind") != f.Kind || link.S("host") != f.Remote.Host || link.S("project") != f.Remote.Project)
            throw new UserError($"This session is linked to {link.S("host")}/{link.S("project")} ({link.S("kind")}), but the settings now point at {f.Remote.Host}/{f.Remote.Project} ({f.Kind}). Link the merge request again.");
        var mr = f.Get(link.L("id"));  // fresh: inline comments anchor to the current head commit
        var notes = pick.Select(c => new ForgeNote(c.S("id"), c.S("file"), c.L("line"), c.S("side"), c.S("text").Trim())).ToList();
        var results = f.Push(mr, notes);
        var now = Util.Now();
        app.ModifySession(sid, s2 =>
        {
            foreach (var r in results.Where(r => r.Ok))
                if (s2["comments"].Items().OfType<JsonObject>().FirstOrDefault(c => c.S("id") == r.Id) is { } c)
                    c["pushed"] = new JsonObject { ["key"] = key, ["id"] = link.L("id"), ["url"] = link.S("url"), ["mode"] = r.Mode, ["at"] = now };
        });
        var failed = new JsonArray(results.Where(r => !r.Ok).Select(r => (JsonNode?)new JsonObject { ["id"] = r.Id, ["error"] = r.Error }).ToArray());
        app.Store.Event(sid, new JsonObject
        {
            ["type"] = "mr-pushed", ["mr"] = key,
            ["pushed"] = J.StrArr(results.Where(r => r.Ok).Select(r => r.Id)), ["failed"] = failed.DeepClone(),
        });
        return new JsonObject
        {
            ["pushed"] = results.Count(r => r.Ok), ["inline"] = results.Count(r => r.Ok && r.Mode == "inline"),
            ["general"] = results.Count(r => r.Ok && r.Mode == "general"), ["failed"] = failed, ["url"] = link.S("url"),
        };
    }

    static JsonObject RunPreview(App app, JsonNode b)
    {
        var s = app.Store.Load(b.S("sessionId"));
        var p = app.Preview(s, b.S("action"), b.S("details"));
        return new JsonObject
        {
            ["round"] = p.N, ["prompt"] = p.Prompt, ["commandTemplate"] = p.CommandTemplate, ["argv0"] = p.Argv.FirstOrDefault() ?? "",
            ["comments"] = p.CommentIds.Count, ["base"] = p.Base, ["compare"] = p.Compare, ["warnings"] = J.StrArr(p.Warnings),
        };
    }

    static JsonObject AdaptApply(App app, JsonNode b)
    {
        var scope = b.S("scope");
        var path = scope == "project" ? app.ProjectSettingsPath : app.UserSettingsPath;
        if (scope == "project" && !app.ProjectSettingsTrusted())
            throw new UserError("The project settings file is not approved yet. Review it first, or apply the suggestions to your user settings.");
        var settings = scope == "project" ? app.ProjectSettings() : Config.Load(path);
        if (settings["steering"] is not JsonArray) settings["steering"] = new JsonArray();
        var list = (JsonArray)settings["steering"]!;
        int applied = 0;
        foreach (var sg in b["suggestions"].Items())
        {
            var text = sg.S("text").Trim();
            if (text.Length == 0) continue;
            var replaces = sg.S("replaces");
            var ctx = J.StrArr(sg["contexts"].StrList().Where(c => c is "review" or "fix" or "implement" or "adapt"));
            var existing = replaces.Length == 0 ? null : list.OfType<JsonObject>().FirstOrDefault(e => e.S("id") == replaces);
            if (existing != null)
            {
                existing["text"] = text;
                if (ctx.Count > 0) existing["contexts"] = ctx;
            }
            else list.Add(new JsonObject { ["id"] = Util.ShortId(), ["text"] = text, ["contexts"] = ctx, ["enabled"] = true, ["source"] = "adapt" });
            applied++;
        }
        if (scope == "project") app.SaveProjectSettings(settings); else Config.Save(path, settings);
        var sid = b.S("sessionId");
        if (sid.Length > 0)
        {
            var ids = b["suggestions"].Items().Select(x => x.S("id")).ToHashSet();
            try
            {
                app.ModifySession(sid, s =>
                {
                    foreach (var x in s["suggestions"].Items().OfType<JsonObject>())
                        if (ids.Contains(x.S("id"))) { x["status"] = "applied"; x["appliedScope"] = scope; }
                });
            }
            catch { }
            app.Store.Event(sid, new JsonObject { ["type"] = "suggestions-applied", ["scope"] = scope, ["suggestions"] = b["suggestions"]?.DeepClone() });
        }
        app.Emit(new JsonObject { ["type"] = "settings" });
        return new JsonObject { ["applied"] = applied };
    }

    // ---------------------------------------------------------------- settings

    static JsonObject SettingsGet(App app)
    {
        var user = Config.Normalize(Config.Load(app.UserSettingsPath));
        var project = Config.Normalize(app.ProjectSettings());
        return new JsonObject
        {
            ["user"] = user.DeepClone(), ["project"] = project.DeepClone(), ["merged"] = Config.Merge(user, project),
            ["projectTrusted"] = app.ProjectSettingsTrusted(),
            ["defaults"] = Config.Defaults(), ["userPath"] = app.UserSettingsPath, ["projectPath"] = app.ProjectSettingsPath,
        };
    }

    /// What the approval dialog shows: the raw file plus every command-like value it sets.
    static JsonObject ProjectTrustGet(App app)
    {
        var f = app.ProjectSettingsFile();
        var trusted = app.TrustedHash();
        var commands = new JsonArray();
        var parseError = "";
        if (f.Exists)
        {
            JsonNode? parsed = null;
            try { parsed = J.Parse(f.Text); } catch (Exception e) { parseError = e.Message; }
            if (parsed is JsonObject o)
            {
                void Add(string key, JsonNode? v)
                {
                    if (v is null) return;
                    var text = v is JsonValue jv && jv.TryGetValue<string>(out var str) ? str : v.ToJsonString();
                    if (text.Trim().Length > 0) commands.Add(new JsonObject { ["key"] = key, ["value"] = text });
                }
                foreach (var k in new[] { "agentCommand", "agentTerminalCommand", "browserCommand", "shell", "interactiveShell" }) Add(k, o[k]);
                if (o["commands"] is JsonObject cmds) foreach (var (k, v) in cmds) Add($"commands.{k}", v);
                int i = 0;
                foreach (var hk in o["hooks"].Items())
                {
                    i++;
                    Add($"hooks[{i}] {hk.S("event")} {hk.S("name")}".TrimEnd(), hk["command"]);
                }
            }
            else if (parsed is not null) parseError = "not a JSON object";
        }
        return new JsonObject
        {
            ["exists"] = f.Exists, ["path"] = app.ProjectSettingsPath, ["hash"] = f.Hash,
            ["trusted"] = !f.Exists || f.Hash == trusted, ["changed"] = trusted.Length > 0 && f.Exists && f.Hash != trusted,
            ["text"] = Util.Head(f.Text, 512 * 1024), ["commands"] = commands, ["parseError"] = parseError,
        };
    }

    /// Approve (trust: true + the hash the user saw) or revoke approval of the project settings file.
    static JsonObject ProjectTrustSet(App app, JsonNode b)
    {
        if (!b.B("trust")) app.SetTrustedHash("");
        else
        {
            var f = app.ProjectSettingsFile();
            if (!f.Exists) throw new UserError("there is no project settings file");
            if (b.S("hash") != f.Hash) throw new UserError("The project settings file changed while you were reviewing it. Review it again.");
            app.SetTrustedHash(f.Hash);
        }
        app.Emit(new JsonObject { ["type"] = "settings" });
        return ProjectTrustGet(app);
    }

    static void EnsureIds(JsonObject v, string key)
    {
        foreach (var it in v[key].Items().OfType<JsonObject>())
        {
            if (it.S("id").Length == 0) it["id"] = Util.ShortId();
            it.Remove("scope");
        }
    }

    static JsonObject SettingsSave(App app, JsonNode b)
    {
        if (b["settings"] is not JsonObject src) throw new UserError("settings must be an object");
        var s = (JsonObject)src.DeepClone();
        EnsureIds(s, "steering");
        EnsureIds(s, "hooks");
        s = Config.Normalize(s);
        if (s["prompts"] is JsonArray prompts)
        {
            var seen = new HashSet<string>();
            var keep = new JsonArray();
            foreach (var it in prompts.OfType<JsonObject>())
            {
                var name = Config.SanitizeName(it.S("name"));
                if (name.Length == 0 || !seen.Add(name.ToLowerInvariant())) continue;
                var c = (JsonObject)it.DeepClone();
                c.Remove("scope");
                c["name"] = name;
                keep.Add(c);
            }
            s["prompts"] = keep;
        }
        switch (b.S("scope"))
        {
            case "project": app.SaveProjectSettings(s); break;
            case "user": Config.Save(app.UserSettingsPath, s); break;
            default: throw new UserError("scope must be user or project");
        }
        app.Emit(new JsonObject { ["type"] = "settings" });
        return SettingsGet(app);
    }
}
