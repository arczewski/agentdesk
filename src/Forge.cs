// Merge requests on the project's git host: list open MRs, link one to a review session and post review
// comments to it. GitLab goes through the glab CLI (its own login); Forgejo through its REST API, with a
// token from FORGEJO_TOKEN / BERG_TOKEN or the git credentials stored for the remote's host.
// (berg, the Codeberg CLI, is archived and can only comment interactively, so it cannot be driven from here.)
// The host and project come from the review folder's git remote; nothing is configured per repository.
using System.Diagnostics;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentDesk;

/// A parsed git remote: Host may carry a port (web URLs only); Project is "owner/repo" or "group/sub/repo".
public sealed record ForgeRemote(string Name, string Host, string Project, string Scheme);

/// One comment to post. Side "old" = a line of the old version of the file.
public sealed record ForgeNote(string Id, string File, long Line, string Side, string Body);

public sealed record ForgeResult(string Id, bool Ok, string Mode, string Error);

public abstract class Forge
{
    public ForgeRemote Remote { get; }
    protected readonly string Root;
    protected Forge(string root, ForgeRemote remote) { Root = root; Remote = remote; }

    public abstract string Kind { get; }
    /// Open merge requests, most recently updated first: [{id, title, url, source, target, author, draft}].
    public abstract JsonArray List();
    /// One merge request, with the commits inline comments anchor to (headSha, baseSha, startSha).
    public abstract JsonObject Get(long id);
    /// Post each note inline on its file/line, or as a general comment naming the place when the host refuses the line.
    public abstract List<ForgeResult> Push(JsonObject mr, IReadOnlyList<ForgeNote> notes);

    /// The ref the forge keeps for a merge request's head commit (works for merge requests from forks too).
    public string HeadRef(long id) => Kind == "glab" ? $"refs/merge-requests/{id}/head" : $"refs/pull/{id}/head";

    public JsonObject Info() => new()
    {
        ["kind"] = Kind, ["remote"] = Remote.Name, ["host"] = Remote.Host, ["project"] = Remote.Project,
    };

    /// "glab" / "forgejo" (also accepts "gitlab" and "berg"), or "" when merge requests are switched off ("off").
    public static string KindOf(JsonNode settings) => settings.S("forgeCli").Trim().ToLowerInvariant() switch
    {
        "glab" or "gitlab" => "glab",
        "forgejo" or "berg" or "gitea" => "forgejo",
        _ => "",
    };

    public static Forge For(string root, JsonNode settings)
    {
        var kind = KindOf(settings);
        if (kind.Length == 0) throw new UserError("Merge requests are off. Choose GitLab (glab) or Forgejo in Settings → Merge requests (user or project scope).");
        var remote = FindRemote(root, settings.S("forgeRemote").Trim());
        return kind == "glab" ? new GitLab(root, remote) : new Forgejo(root, remote);
    }

    public static ForgeRemote FindRemote(string root, string preferred)
    {
        var names = Git.Run(root, "remote").Stdout.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        if (names.Length == 0) throw new UserError("This repository has no git remote, so there is no host to find merge requests on.");
        string name;
        if (preferred.Length > 0)
            name = names.Contains(preferred) ? preferred : throw new UserError($"There is no git remote named '{preferred}' (remotes: {string.Join(", ", names)}).");
        else name = names.Contains("origin") ? "origin" : names[0];
        var url = Git.Run(root, "remote", "get-url", name).Stdout.Trim();
        return ParseRemote(name, url) ?? throw new UserError($"Cannot tell the host and project from the URL of remote '{name}'.");
    }

    /// https://host[:port]/group/repo(.git), ssh://git@host[:port]/group/repo(.git), git@host:group/repo(.git).
    public static ForgeRemote? ParseRemote(string name, string url)
    {
        string host, path, scheme = "https";
        if (url.Contains("://"))
        {
            if (!Uri.TryCreate(url, UriKind.Absolute, out var u) || u.Host.Length == 0) return null;
            host = u.Host;
            if (u.Scheme is "http" or "https")
            {
                scheme = u.Scheme;
                if (!u.IsDefaultPort) host += ":" + u.Port;
            }
            path = Uri.UnescapeDataString(u.AbsolutePath);
        }
        else
        {
            var m = Regex.Match(url, @"^(?:[^@/\s]+@)?([^:/\s]+):(?!//)(.+)$");
            if (!m.Success) return null;
            host = m.Groups[1].Value;
            path = m.Groups[2].Value;
        }
        path = path.Trim('/');
        if (path.EndsWith(".git", StringComparison.OrdinalIgnoreCase)) path = path[..^4];
        if (!path.Contains('/') || path.Split('/').Any(p => p.Length == 0 || p == "." || p == "..")) return null;
        return new ForgeRemote(name, host, path, scheme);
    }

    protected static string Where(ForgeNote n) => n.File.Length == 0 ? "" : $"`{n.File}{(n.Line > 0 ? ":" + n.Line : "")}`{(n.Side == "old" ? " (old version)" : "")}";

    protected static string GeneralBody(ForgeNote n) => n.File.Length == 0 ? n.Body : $"**{Where(n)}**\n\n{n.Body}";

    /// Runs an executable found on PATH (or the usual install folders), never through a shell.
    public static GitOut Exec(string exe, string cwd, IEnumerable<string> args, string? stdin = null, IDictionary<string, string>? env = null, int timeoutMs = 60000)
    {
        var path = FindExe(exe) ?? throw new UserError($"'{exe}' was not found. Install it and make sure it is on PATH (agentdesk also looks in /opt/homebrew/bin, /usr/local/bin and ~/.local/bin).");
        var psi = new ProcessStartInfo(path)
        {
            WorkingDirectory = cwd, UseShellExecute = false,
            RedirectStandardOutput = true, RedirectStandardError = true, RedirectStandardInput = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8,
        };
        foreach (var a in args) psi.ArgumentList.Add(a);
        psi.Environment["NO_COLOR"] = "1";
        psi.Environment["NO_PROMPT"] = "1";
        psi.Environment["GIT_TERMINAL_PROMPT"] = "0";
        if (env != null) foreach (var (k, v) in env) psi.Environment[k] = v;
        try
        {
            using var p = Process.Start(psi)!;
            var so = p.StandardOutput.ReadToEndAsync();
            var se = p.StandardError.ReadToEndAsync();
            if (stdin != null) p.StandardInput.Write(stdin);
            p.StandardInput.Close();
            if (!p.WaitForExit(timeoutMs))
            {
                try { p.Kill(true); } catch { }
                return new GitOut(-1, "", $"{exe} did not finish within {timeoutMs / 1000} s");
            }
            return new GitOut(p.ExitCode, so.Result, se.Result);
        }
        catch (Exception e) { return new GitOut(-1, "", $"failed to run {exe}: {e.Message}"); }
    }

    public static string? FindExe(string exe)
    {
        var names = OperatingSystem.IsWindows() ? new[] { exe + ".exe", exe + ".cmd", exe } : new[] { exe };
        var dirs = (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries).ToList();
        var home = Util.HomeDir();
        dirs.AddRange(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", Path.Combine(home, ".local", "bin"), Path.Combine(home, "bin"), Path.Combine(home, "go", "bin")]);
        foreach (var d in dirs)
            foreach (var n in names)
            {
                var f = Path.Combine(d, n);
                if (File.Exists(f)) return f;
            }
        return null;
    }
}

// ---------------------------------------------------------------- GitLab (glab)

public sealed class GitLab(string root, ForgeRemote remote) : Forge(root, remote)
{
    public override string Kind => "glab";

    string P => "projects/" + Uri.EscapeDataString(Remote.Project);

    JsonNode? Api(string endpoint, JsonNode? body = null)
    {
        var args = new List<string> { "api", "--hostname", Remote.Host };
        if (body != null) args.AddRange(["--method", "POST", "--header", "Content-Type: application/json", "--input", "-"]);
        args.Add(endpoint);
        var o = Exec("glab", Root, args, body?.Dump());
        if (o.Code != 0)
        {
            var msg = (o.Stderr.Trim() + "\n" + o.Stdout.Trim()).Trim();
            if (msg.Contains("401") || msg.Contains("auth", StringComparison.OrdinalIgnoreCase))
                msg += $"\nIs glab logged in to {Remote.Host}? Run: glab auth login --hostname {Remote.Host}";
            throw new UserError($"glab api {endpoint}: {Util.Head(msg, 600)}");
        }
        return J.Parse(o.Stdout);
    }

    static JsonObject Mr(JsonNode m) => new()
    {
        ["id"] = m.L("iid"), ["title"] = m.S("title"), ["url"] = m.S("web_url"),
        ["source"] = m.S("source_branch"), ["target"] = m.S("target_branch"),
        ["author"] = m["author"].S("username"), ["draft"] = m.B("draft") || m.B("work_in_progress"),
        ["updated"] = m.S("updated_at"), ["description"] = Util.Head(m.S("description"), 20000),
        ["headSha"] = m["diff_refs"].S("head_sha"), ["baseSha"] = m["diff_refs"].S("base_sha"), ["startSha"] = m["diff_refs"].S("start_sha"),
    };

    public override JsonArray List() =>
        new(Api($"{P}/merge_requests?state=opened&order_by=updated_at&per_page=50").Items().Where(m => m != null).Select(m => (JsonNode?)Mr(m!)).ToArray());

    public override JsonObject Get(long id) => Mr(Api($"{P}/merge_requests/{id}") ?? throw new UserError($"merge request !{id} not found"));

    public override List<ForgeResult> Push(JsonObject mr, IReadOnlyList<ForgeNote> notes)
    {
        var id = mr.L("id");
        var output = new List<ForgeResult>();
        foreach (var n in notes)
        {
            string? inlineError = null;
            if (n.File.Length > 0 && n.Line > 0 && mr.S("headSha").Length > 0)
            {
                var pos = new JsonObject
                {
                    ["position_type"] = "text", ["base_sha"] = mr.S("baseSha"), ["start_sha"] = mr.S("startSha"), ["head_sha"] = mr.S("headSha"),
                    ["old_path"] = n.File, ["new_path"] = n.File,
                };
                pos[n.Side == "old" ? "old_line" : "new_line"] = n.Line;
                try
                {
                    Api($"{P}/merge_requests/{id}/discussions", new JsonObject { ["body"] = n.Body, ["position"] = pos });
                    output.Add(new ForgeResult(n.Id, true, "inline", ""));
                    continue;
                }
                catch (UserError e) { inlineError = e.Message; } // usually: the line is not part of the MR diff
            }
            try
            {
                Api($"{P}/merge_requests/{id}/notes", new JsonObject { ["body"] = GeneralBody(n) });
                output.Add(new ForgeResult(n.Id, true, "general", ""));
            }
            catch (UserError e) { output.Add(new ForgeResult(n.Id, false, "", inlineError != null ? $"{e.Message} (inline: {inlineError})" : e.Message)); }
        }
        return output;
    }
}

// ---------------------------------------------------------------- Forgejo (REST API)

public sealed class Forgejo(string root, ForgeRemote remote) : Forge(root, remote)
{
    static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(30) };

    public override string Kind => "forgejo";

    string Base => $"{Remote.Scheme}://{Remote.Host}/api/v1/repos/{string.Join('/', Remote.Project.Split('/').Select(Uri.EscapeDataString))}";

    AuthenticationHeaderValue? _auth;
    string _authFrom = "";

    /// FORGEJO_TOKEN, then BERG_TOKEN, then the username/password (or token) git has stored for this host.
    AuthenticationHeaderValue Auth()
    {
        if (_auth != null) return _auth;
        foreach (var v in new[] { "FORGEJO_TOKEN", "BERG_TOKEN" })
            if (Environment.GetEnvironmentVariable(v) is { Length: > 0 } t)
            {
                _authFrom = v;
                return _auth = new AuthenticationHeaderValue("token", t.Trim());
            }
        var o = Git.Run(Root, ["credential", "fill"], new Dictionary<string, string> { ["GIT_TERMINAL_PROMPT"] = "0", ["GIT_ASKPASS"] = "", ["SSH_ASKPASS"] = "" },
            $"protocol={Remote.Scheme}\nhost={Remote.Host}\n\n");
        string user = "", pass = "";
        if (o.Code == 0)
            foreach (var line in o.Stdout.Split('\n'))
            {
                if (line.StartsWith("username=")) user = line[9..].TrimEnd('\r');
                else if (line.StartsWith("password=")) pass = line[9..].TrimEnd('\r');
            }
        if (pass.Length == 0)
            throw new UserError($"No credentials for {Remote.Host}. Create an access token at {Remote.Scheme}://{Remote.Host}/user/settings/applications (scopes: read+write repository and issue) and start agentdesk with FORGEJO_TOKEN set, or let git store HTTPS credentials for this host.");
        _authFrom = "git credentials";
        return _auth = new AuthenticationHeaderValue("Basic", Convert.ToBase64String(Encoding.UTF8.GetBytes($"{user}:{pass}")));
    }

    JsonNode? Api(string method, string path, JsonNode? body = null)
    {
        using var req = new HttpRequestMessage(new HttpMethod(method), Base + path);
        req.Headers.Authorization = Auth();
        req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        if (body != null) req.Content = new StringContent(body.Dump(), Encoding.UTF8, "application/json");
        HttpResponseMessage res;
        try { res = Http.Send(req); }
        catch (Exception e) { throw new UserError($"{Remote.Host}: {e.Message}"); }
        using (res)
        {
            var text = res.Content.ReadAsStringAsync().GetAwaiter().GetResult();
            if (res.IsSuccessStatusCode) return text.Length == 0 ? null : J.Parse(text);
            var msg = J.Parse(text) is JsonObject eo && eo.S("message").Length > 0 ? eo.S("message") : Util.Head(text.Trim(), 300);
            var hint = (int)res.StatusCode is 401 or 403 ? $" (credentials from {_authFrom} were refused: check the token and its scopes)" : "";
            throw new UserError($"{Remote.Host} {method} {path}: {(int)res.StatusCode} {msg}{hint}");
        }
    }

    static JsonObject Pr(JsonNode p) => new()
    {
        ["id"] = p.L("number"), ["title"] = p.S("title"), ["url"] = p.S("html_url"),
        ["source"] = p["head"].S("ref"), ["target"] = p["base"].S("ref"),
        ["author"] = p["user"].S("login"), ["draft"] = p.B("draft") || Regex.IsMatch(p.S("title"), @"^\s*(\[?WIP\]?|Draft):?\s", RegexOptions.IgnoreCase),
        ["updated"] = p.S("updated_at"), ["description"] = Util.Head(p.S("body"), 20000),
        ["headSha"] = p["head"].S("sha"), ["baseSha"] = p.S("merge_base"), ["startSha"] = p["base"].S("sha"),
    };

    public override JsonArray List() =>
        new(Api("GET", "/pulls?state=open&sort=recentupdate&limit=50").Items().Where(p => p != null).Select(p => (JsonNode?)Pr(p!)).ToArray());

    public override JsonObject Get(long id) => Pr(Api("GET", $"/pulls/{id}") ?? throw new UserError($"pull request #{id} not found"));

    static JsonObject ReviewComment(ForgeNote n)
    {
        var c = new JsonObject { ["path"] = n.File, ["body"] = n.Body };
        c[n.Side == "old" ? "old_position" : "new_position"] = n.Line;
        return c;
    }

    public override List<ForgeResult> Push(JsonObject mr, IReadOnlyList<ForgeNote> notes)
    {
        var id = mr.L("id");
        var output = new List<ForgeResult>();
        var inline = notes.Where(n => n.File.Length > 0 && n.Line > 0).ToList();
        // one review carrying every inline comment (one notification); if the host refuses it, go one by one
        if (inline.Count > 1)
        {
            try
            {
                Api("POST", $"/pulls/{id}/reviews", new JsonObject
                {
                    ["event"] = "COMMENT", ["body"] = "", ["commit_id"] = mr.S("headSha"),
                    ["comments"] = new JsonArray(inline.Select(n => (JsonNode?)ReviewComment(n)).ToArray()),
                });
                output.AddRange(inline.Select(n => new ForgeResult(n.Id, true, "inline", "")));
                inline.Clear();
            }
            catch (UserError) { }
        }
        foreach (var n in notes)
        {
            if (output.Any(r => r.Id == n.Id)) continue;
            string? inlineError = null;
            if (inline.Contains(n))
            {
                try
                {
                    Api("POST", $"/pulls/{id}/reviews", new JsonObject
                    {
                        ["event"] = "COMMENT", ["body"] = "", ["commit_id"] = mr.S("headSha"), ["comments"] = new JsonArray(ReviewComment(n)),
                    });
                    output.Add(new ForgeResult(n.Id, true, "inline", ""));
                    continue;
                }
                catch (UserError e) { inlineError = e.Message; }
            }
            try
            {
                Api("POST", $"/issues/{id}/comments", new JsonObject { ["body"] = GeneralBody(n) });
                output.Add(new ForgeResult(n.Id, true, "general", ""));
            }
            catch (UserError e) { output.Add(new ForgeResult(n.Id, false, "", inlineError != null ? $"{e.Message} (inline: {inlineError})" : e.Message)); }
        }
        return output;
    }
}
