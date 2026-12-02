// Git integration via the `git` executable (argument lists, never a shell).
using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;

namespace AgentDesk;

public sealed record GitOut(int Code, string Stdout, string Stderr);

public static class Git
{
    /// AGENTDESK_TRACE=1 logs every git call with its duration to stderr (diagnosing slow machines).
    static readonly bool Trace = Environment.GetEnvironmentVariable("AGENTDESK_TRACE") == "1";

    public static GitOut Run(string root, IEnumerable<string> args, IDictionary<string, string>? env = null, string? stdin = null)
    {
        var psi = new ProcessStartInfo("git")
        {
            WorkingDirectory = root,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            RedirectStandardInput = true,
            UseShellExecute = false,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        foreach (var a in new[] { "-c", "core.quotepath=false", "-c", "color.ui=never" }) psi.ArgumentList.Add(a);
        foreach (var a in args) psi.ArgumentList.Add(a);
        psi.Environment["GIT_TERMINAL_PROMPT"] = "0";
        psi.Environment["GIT_EDITOR"] = ":";
        psi.Environment["GIT_MERGE_AUTOEDIT"] = "no";
        if (env != null) foreach (var (k, v) in env) psi.Environment[k] = v;
        var sw = Trace ? Stopwatch.StartNew() : null;
        try
        {
            using var p = Process.Start(psi)!;
            var so = p.StandardOutput.ReadToEndAsync();
            var se = p.StandardError.ReadToEndAsync();
            if (stdin != null) p.StandardInput.Write(stdin);
            p.StandardInput.Close();
            p.WaitForExit();
            if (sw != null) Console.Error.WriteLine($"[git {sw.ElapsedMilliseconds,5} ms] {string.Join(' ', args)}");
            return new GitOut(p.ExitCode, so.Result, se.Result);
        }
        catch (Exception e)
        {
            return new GitOut(-1, "", "failed to run git: " + e.Message);
        }
    }

    public static GitOut Run(string root, params string[] args) => Run(root, (IEnumerable<string>)args);

    /// stdout on success, otherwise a UserError with the combined output.
    public static string Ok(string root, params string[] args)
    {
        var o = Run(root, args);
        if (o.Code == 0) return o.Stdout;
        throw new UserError($"git {string.Join(" ", args)}: {o.Stderr.Trim()}{(o.Stdout.Trim().Length > 0 ? "\n" + o.Stdout.Trim() : "")}");
    }

    public static JsonObject OutJson(GitOut o) => new() { ["ok"] = o.Code == 0, ["code"] = o.Code, ["stdout"] = o.Stdout, ["stderr"] = o.Stderr };

    public static string? Toplevel(string dir)
    {
        var o = Run(dir, "rev-parse", "--show-toplevel");
        return o.Code == 0 ? Paths.Canonical(o.Stdout.Trim()) : null;
    }

    public static string? GitDir(string root)
    {
        var o = Run(root, "rev-parse", "--absolute-git-dir");
        return o.Code == 0 ? o.Stdout.Trim() : null;
    }

    public static string CurrentBranch(string root)
    {
        var o = Run(root, "symbolic-ref", "--short", "-q", "HEAD");
        if (o.Code == 0) return o.Stdout.Trim();
        var h = Run(root, "rev-parse", "--short", "HEAD");
        return h.Code == 0 ? $"(detached {h.Stdout.Trim()})" : "";
    }

    /// Best guess for the base branch of a review: setting > origin/HEAD > main/master.
    public static string DefaultBase(string root, string configured)
    {
        if (!string.IsNullOrWhiteSpace(configured)) return configured.Trim();
        var o = Run(root, "symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD");
        if (o.Code == 0 && o.Stdout.Trim().Length > 0) return o.Stdout.Trim();
        foreach (var b in new[] { "main", "master", "develop", "trunk" })
            if (Run(root, "rev-parse", "--verify", "-q", b).Code == 0) return b;
        return "HEAD";
    }

    public static bool ValidRef(string r) =>
        r.Length > 0 && !r.StartsWith('-') && r.Length < 512 && !r.Any(c => char.IsControl(c) || c == ' ');

    public static string CheckedRef(string r) => ValidRef(r) ? r : throw new UserError($"invalid ref '{r}'");

    static string[] Z(string s) => s.Split('\0', StringSplitOptions.RemoveEmptyEntries);

    public static JsonObject Status(string root)
    {
        var o = Run(root, "status", "--porcelain=v1", "-z", "-b", "--untracked-files=all");
        if (o.Code != 0) return new JsonObject { ["isRepo"] = false, ["error"] = o.Stderr.Trim() };
        string branch = "", upstream = "";
        long ahead = 0, behind = 0;
        var files = new JsonArray();
        var conflicted = new JsonArray();
        var parts = o.Stdout.Split('\0');
        for (int i = 0; i < parts.Length; i++)
        {
            var p = parts[i];
            if (p.Length == 0) continue;
            if (p.StartsWith("## "))
            {
                var hd = p[3..];
                string names = hd, track = "";
                int k = hd.IndexOf(" [", StringComparison.Ordinal);
                if (k >= 0) { names = hd[..k]; track = hd[(k + 2)..].TrimEnd(']'); }
                int dots = names.IndexOf("...", StringComparison.Ordinal);
                if (dots >= 0) { branch = names[..dots]; upstream = names[(dots + 3)..]; }
                else branch = names.Replace("No commits yet on ", "");
                foreach (var t in track.Split(", "))
                {
                    if (t.StartsWith("ahead ")) long.TryParse(t[6..], out ahead);
                    if (t.StartsWith("behind ")) long.TryParse(t[7..], out behind);
                }
                continue;
            }
            if (p.Length < 4) continue;
            string x = p[..1], y = p[1..2], path = p[3..], orig = "";
            if (x is "R" or "C") orig = i + 1 < parts.Length ? parts[++i] : "";
            bool conflict = p[..2] is "DD" or "AU" or "UD" or "UA" or "DU" or "AA" or "UU";
            if (conflict) conflicted.Add(path);
            files.Add(new JsonObject { ["path"] = path, ["index"] = x, ["work"] = y, ["orig"] = orig, ["conflict"] = conflict });
        }
        if (branch == "HEAD (no branch)") branch = CurrentBranch(root);
        var gd = GitDir(root);
        bool Has(string n) => gd != null && Path.Exists(Path.Combine(gd, n));
        var state = Has("rebase-merge") || Has("rebase-apply") ? "rebasing" : Has("MERGE_HEAD") ? "merging"
            : Has("CHERRY_PICK_HEAD") ? "cherry-picking" : Has("REVERT_HEAD") ? "reverting" : "";
        return new JsonObject
        {
            ["isRepo"] = true, ["branch"] = branch, ["upstream"] = upstream, ["ahead"] = ahead, ["behind"] = behind,
            ["head"] = Run(root, "rev-parse", "--short", "HEAD").Stdout.Trim(), ["files"] = files, ["conflicted"] = conflicted, ["state"] = state,
        };
    }

    public static JsonObject Branches(string root)
    {
        const string fmt = "%(refname)%1f%(refname:short)%1f%(objectname:short)%1f%(upstream:short)%1f%(upstream:track)%1f%(committerdate:relative)%1f%(subject)%1f%(HEAD)";
        var o = Run(root, "for-each-ref", "--format=" + fmt, "--sort=-committerdate", "refs/heads", "refs/remotes");
        var local = new JsonArray();
        var remote = new JsonArray();
        foreach (var l in o.Stdout.Split('\n'))
        {
            var f = l.Split('\x1f');
            if (f.Length < 8 || f[0].EndsWith("/HEAD")) continue;
            var b = new JsonObject
            {
                ["ref"] = f[0], ["name"] = f[1], ["hash"] = f[2], ["upstream"] = f[3], ["track"] = f[4],
                ["date"] = f[5], ["subject"] = f[6], ["current"] = f[7] == "*",
            };
            (f[0].StartsWith("refs/heads/") ? local : remote).Add(b);
        }
        var tags = J.StrArr(Run(root, "tag", "--sort=-creatordate").Stdout.Split('\n', StringSplitOptions.RemoveEmptyEntries).Take(200));
        return new JsonObject { ["local"] = local, ["remote"] = remote, ["tags"] = tags, ["current"] = CurrentBranch(root) };
    }

    public static JsonObject Graph(string root, int limit, bool all)
    {
        var args = new List<string> { "log", "--graph", "--date-order", "--format=%x1f%H%x1f%h%x1f%D%x1f%an%x1f%ar%x1f%s%x1f%P", $"-n{Math.Clamp(limit, 10, 5000)}" };
        if (all) args.Add("--all");
        var o = Run(root, args);
        var rows = new JsonArray();
        foreach (var l in o.Stdout.Split('\n'))
        {
            if (l.Length == 0) continue;
            int k = l.IndexOf('\x1f');
            if (k < 0) { rows.Add(new JsonObject { ["graph"] = l }); continue; }
            var f = l[(k + 1)..].Split('\x1f');
            string F(int i) => i < f.Length ? f[i] : "";
            rows.Add(new JsonObject
            {
                ["graph"] = l[..k], ["hash"] = F(0), ["short"] = F(1), ["refs"] = F(2), ["author"] = F(3),
                ["date"] = F(4), ["subject"] = F(5), ["parents"] = F(6),
            });
        }
        return new JsonObject { ["rows"] = rows, ["error"] = o.Code != 0 ? o.Stderr.Trim() : "" };
    }

    public static JsonArray Worktrees(string root)
    {
        var o = Run(root, "worktree", "list", "--porcelain");
        var output = new JsonArray();
        var cur = new JsonObject();
        foreach (var l in o.Stdout.Split('\n').Append(""))
        {
            if (l.Length == 0)
            {
                if (cur["path"] is not null) { output.Add(cur); cur = new JsonObject(); }
                continue;
            }
            int sp = l.IndexOf(' ');
            string k = sp < 0 ? l : l[..sp], v = sp < 0 ? "" : l[(sp + 1)..];
            switch (k)
            {
                case "worktree": cur["path"] = Paths.Canonical(v); break;
                case "HEAD": cur["head"] = v[..Math.Min(10, v.Length)]; break;
                case "branch": cur["branch"] = v.StartsWith("refs/heads/") ? v[11..] : v; break;
                case "detached": cur["detached"] = true; break;
                case "bare": cur["bare"] = true; break;
                case "locked": cur["locked"] = true; break;
                case "prunable": cur["prunable"] = true; break;
            }
        }
        return output;
    }

    /// Unified diff text for a file (or all files when path is empty).
    public static string Diff(string root, string mode, string path, string bas, bool untracked, int context)
    {
        var u = $"-U{Math.Clamp(context, 0, 100000)}";
        if (untracked && path.Length > 0)
        {
            var o = Run(root, "diff", "--no-color", "--no-ext-diff", u, "--no-index", "--", "/dev/null", path);
            return o.Code <= 1 ? o.Stdout : throw new UserError(o.Stderr);
        }
        var args = new List<string> { "diff", "--no-color", "--no-ext-diff", "-M", u };
        switch (mode)
        {
            case "staged": args.Add("--cached"); break;
            case "head": args.Add("HEAD"); break;
            case "base": args.Add(bas); break; // base vs working tree (includes uncommitted work)
            case "range": args.Add(bas); break; // "a...b" or "a..b"
        }
        args.Add("--");
        if (path.Length > 0) args.Add(path);
        var r = Run(root, args);
        return r.Code == 0 ? r.Stdout : throw new UserError(r.Stderr);
    }

    static JsonArray NameStatusFiles(string stdout)
    {
        var output = new JsonArray();
        var it = Z(stdout);
        for (int i = 0; i < it.Length; i++)
        {
            var status = it[i][..1];
            if (status is "R" or "C")
            {
                var a = i + 1 < it.Length ? it[++i] : "";
                var b = i + 1 < it.Length ? it[++i] : "";
                output.Add(new JsonObject { ["path"] = b, ["status"] = status, ["orig"] = a });
            }
            else output.Add(new JsonObject { ["path"] = i + 1 < it.Length ? it[++i] : "", ["status"] = status, ["orig"] = "" });
        }
        return output;
    }

    /// Files changed between base and working tree, plus untracked files.
    public static JsonObject ChangedVs(string root, string bas)
    {
        var o = Run(root, "diff", "--name-status", "-z", "-M", bas, "--");
        var files = NameStatusFiles(o.Stdout);
        foreach (var p in Z(Run(root, "ls-files", "--others", "--exclude-standard", "-z").Stdout))
            files.Add(new JsonObject { ["path"] = p, ["status"] = "?", ["orig"] = "" });
        return new JsonObject { ["files"] = files, ["error"] = o.Code != 0 ? o.Stderr.Trim() : "" };
    }

    public static JsonObject NameStatus(string root, string range)
    {
        var o = Run(root, "diff", "--name-status", "-z", "-M", range, "--");
        return new JsonObject { ["files"] = NameStatusFiles(o.Stdout), ["error"] = o.Code != 0 ? o.Stderr.Trim() : "" };
    }

    public static JsonObject Commits(string root, string range)
    {
        var o = Run(root, "log", "--reverse", "--format=%H%x1f%h%x1f%an%x1f%ar%x1f%s", range);
        var list = new JsonArray();
        foreach (var l in o.Stdout.Split('\n', StringSplitOptions.RemoveEmptyEntries))
        {
            var f = l.Split('\x1f');
            string F(int i) => i < f.Length ? f[i] : "";
            list.Add(new JsonObject { ["hash"] = F(0), ["short"] = F(1), ["author"] = F(2), ["date"] = F(3), ["subject"] = F(4) });
        }
        return new JsonObject { ["commits"] = list, ["error"] = o.Code != 0 ? o.Stderr.Trim() : "" };
    }

    /// `git diff --numstat -z` → path -> (added, deleted); binary files give (-1, -1).
    static Dictionary<string, (long, long)> Numstat(string output)
    {
        var m = new Dictionary<string, (long, long)>();
        var it = output.Split('\0');
        for (int i = 0; i < it.Length; i++)
        {
            var rec = it[i];
            if (rec.Length == 0) continue;
            var f = rec.Split('\t', 3);
            var path = f.Length > 2 ? f[2] : "";
            if (path.Length == 0) { i++; path = i + 1 < it.Length ? it[++i] : ""; } // rename: "a\td\t\0old\0new"
            long N(string x) => long.TryParse(x, out var v) ? v : -1;
            m[path] = (N(f[0]), f.Length > 1 ? N(f[1]) : -1);
        }
        return m;
    }

    /// Content fingerprint (blob hash) of each path on the right-hand side of a comparison: the
    /// working tree when `to` is empty, else the `to` ref. "deleted" when the file is gone there.
    /// A file marked as reviewed goes back to unreviewed when its fingerprint changes.
    public static Dictionary<string, string> Fingerprints(string root, string to, List<string> paths)
    {
        var m = new Dictionary<string, string>();
        foreach (var p in paths) m[p] = "deleted";
        if (to.Length == 0)
        {
            var existing = paths.Where(p => !p.Contains('\n') && File.Exists(Path.Combine(root, p))).ToList();
            if (existing.Count == 0) return m;
            var lines = Run(root, ["hash-object", "--stdin-paths"], null, string.Join('\n', existing) + "\n").Stdout.Split('\n');
            for (int i = 0; i < existing.Count && i < lines.Length; i++) m[existing[i]] = lines[i].Trim();
            return m;
        }
        foreach (var chunk in paths.Chunk(400))
        {
            var args = new List<string> { "ls-tree", "-r", "-z", "--full-tree", to, "--" };
            args.AddRange(chunk);
            foreach (var e in Z(Run(root, args).Stdout))
            {
                // "<mode> <type> <hash>\t<path>"
                int tab = e.IndexOf('\t');
                if (tab < 0) continue;
                var meta = e[..tab].Split(' ');
                if (meta.Length >= 3) m[e[(tab + 1)..]] = meta[2];
            }
        }
        return m;
    }

    /// Everything the compare view needs. `to` empty = working tree (incl. uncommitted + untracked).
    /// dots = 3 compares against the merge base (what GitLab/GitHub merge requests show), also for the
    /// working tree; dots = 2 compares against the tip of `from` as it is now.
    public static JsonObject Compare(string root, string from, string to, int dots, bool fingerprints = true)
    {
        string Short(string r) => Run(root, "rev-parse", "--short", r).Stdout.Trim();
        var toRef = to.Length == 0 ? "HEAD" : to;
        var mbFull = Run(root, "merge-base", from, toRef).Stdout.Trim();
        var mb = mbFull[..Math.Min(10, mbFull.Length)];
        JsonObject filesJson;
        string stat;
        if (to.Length == 0)
        {
            var bas = dots == 3 && mbFull.Length > 0 ? mbFull : from;
            filesJson = ChangedVs(root, bas);
            stat = Run(root, "diff", "--numstat", "-z", "-M", bas, "--").Stdout;
        }
        else
        {
            var range = $"{from}{(dots == 2 ? ".." : "...")}{to}";
            filesJson = NameStatus(root, range);
            stat = Run(root, "diff", "--numstat", "-z", "-M", range, "--").Stdout;
        }
        var counts = Numstat(stat);
        long adds = 0, dels = 0;
        var files = new JsonArray();
        // folder path first, then file name (files in the root come first), case-insensitive
        static (string, string) SortKey(string p)
        {
            int i = p.LastIndexOf('/');
            return i < 0 ? ("", p) : (p[..i], p[(i + 1)..]);
        }
        var ordered = filesJson["files"].Items()
            .OrderBy(f => SortKey(f.S("path")).Item1, StringComparer.OrdinalIgnoreCase)
            .ThenBy(f => SortKey(f.S("path")).Item2, StringComparer.OrdinalIgnoreCase)
            .ToList();
        foreach (var f0 in ordered)
        {
            var f = (JsonObject)f0!.DeepClone();
            var p = f.S("path");
            if (!counts.TryGetValue(p, out var c))
            {
                c = (0, 0);
                if (f.S("status") == "?")
                {
                    try
                    {
                        var bytes = File.ReadAllBytes(Path.Combine(root, p));
                        c = (bytes.Contains((byte)0) ? -1 : bytes.Count(b => b == '\n'), 0);
                    }
                    catch { }
                }
            }
            if (c.Item1 > 0) adds += c.Item1;
            if (c.Item2 > 0) dels += c.Item2;
            f["add"] = c.Item1;
            f["del"] = c.Item2;
            files.Add(f);
        }
        if (fingerprints)
        {
            var fps = Fingerprints(root, to, files.Select(f => f.S("path")).ToList());
            foreach (var f in files.OfType<JsonObject>()) f["fp"] = fps.GetValueOrDefault(f.S("path"), "");
        }
        var logRange = dots == 2 && to.Length > 0 ? $"{from}..{toRef}" : $"{(mb.Length == 0 ? from : mb)}..{toRef}";
        return new JsonObject
        {
            ["from"] = from, ["to"] = to, ["dots"] = dots, ["fromHash"] = Short(from), ["toHash"] = to.Length == 0 ? "" : Short(to),
            ["mergeBase"] = mb, ["files"] = files, ["add"] = adds, ["del"] = dels,
            ["commits"] = Commits(root, logRange)["commits"]!.DeepClone(), ["error"] = filesJson.S("error"),
        };
    }
}

public static class Paths
{
    /// Absolute path with symlinks resolved where possible (like Rust's canonicalize, without the \\?\ prefix).
    public static string Canonical(string p)
    {
        var full = Path.GetFullPath(p);
        try
        {
            var info = new DirectoryInfo(full);
            if (info.Exists)
            {
                var target = info.ResolveLinkTarget(true);
                if (target != null) full = target.FullName;
            }
            // resolve symlinked parents (e.g. /tmp -> /private/tmp on macOS)
            if (!OperatingSystem.IsWindows() && Path.Exists(full)) full = RealPath(full) ?? full;
        }
        catch { }
        return full.Length > 1 ? full.TrimEnd(Path.DirectorySeparatorChar) : full;
    }

    [System.Runtime.InteropServices.DllImport("libc", EntryPoint = "realpath", SetLastError = true)]
    static extern IntPtr realpath(string path, IntPtr resolved);

    [System.Runtime.InteropServices.DllImport("libc", EntryPoint = "free")]
    static extern void free(IntPtr p);

    static string? RealPath(string p)
    {
        var r = realpath(p, IntPtr.Zero);
        if (r == IntPtr.Zero) return null;
        try { return System.Runtime.InteropServices.Marshal.PtrToStringUTF8(r); }
        finally { free(r); }
    }

    public static bool IsUnder(string path, string root)
    {
        var cmp = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        var r = root.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        return string.Equals(path, root.TrimEnd(Path.DirectorySeparatorChar), cmp) || path.StartsWith(r, cmp);
    }
}
