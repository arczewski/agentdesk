// The projects one agentdesk server has open. Each project is its own App (folder, sessions, terminals,
// events); the browser shows one project per tab (/?p=<id>). The token, port and allowed hosts are shared.
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;

namespace AgentDesk;

public sealed class Projects
{
    readonly object _lock = new();
    readonly List<App> _apps = [];
    /// Closed projects by id, so a tab still showing one can offer to open it again.
    readonly Dictionary<string, string> _closed = [];
    public readonly string Token;
    public int Port;
    public List<string> ExtraHosts = [];
    readonly string _listPath = Path.Combine(Util.HomeDir(), Config.DirName, "open-projects.json");

    public Projects(string token) { Token = token; }

    /// Stable id for a project folder, so a browser tab's /?p=<id> still works after a restart.
    public static string IdFor(string home)
    {
        var key = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS() ? home.ToLowerInvariant() : home;
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(key)))[..10].ToLowerInvariant();
    }

    public List<App> All() { lock (_lock) return [.. _apps]; }

    /// The project a request without ?p= / X-AgentDesk-Project gets: the first one opened.
    public App Default { get { lock (_lock) return _apps[0]; } }

    public App? Get(string id) { lock (_lock) return _apps.FirstOrDefault(a => a.Id == id); }

    /// Folder of a project closed since agentdesk started ("" when unknown).
    public string ClosedHome(string id) { lock (_lock) return _closed.GetValueOrDefault(id, ""); }

    /// Open `dir` (a folder inside a git repository opens the repository root), or return it when already open.
    public App Open(string dir, bool remember = true)
    {
        if (!Directory.Exists(dir)) throw new UserError($"not a directory: {dir}");
        var canon = Paths.Canonical(dir);
        var home = Git.Toplevel(canon) ?? canon;
        var id = IdFor(home);
        App app;
        lock (_lock)
        {
            if (_apps.FirstOrDefault(a => a.Id == id) is { } open) return open;
            app = new App(home, Token) { Id = id };
            _apps.Add(app);
        }
        app.Store.Ensure();
        app.AddRecent(home);
        app.FollowActiveSession();
        try { app.Cleanup(); } catch { }
        app.WatchResponses();
        if (remember) Save();
        return app;
    }

    /// Close a project: its terminals (agents included) are stopped. The last open project stays open.
    public void Close(string id)
    {
        App? app;
        lock (_lock)
        {
            app = _apps.FirstOrDefault(a => a.Id == id) ?? throw new UserError("That project is not open.");
            if (_apps.Count == 1) throw new UserError("The last open project cannot be closed.");
            _apps.Remove(app);
            _closed[id] = app.Home;
        }
        app.Closed = true;
        foreach (var t in app.Terms.All()) t.Kill();
        app.Emit(new JsonObject { ["type"] = "project-closed", ["id"] = id });
        Save();
    }

    /// Reopen the projects that were open when agentdesk last stopped (the start folder comes first).
    public void Restore()
    {
        foreach (var p in Config.LoadAny(_listPath).StrList())
            if (Directory.Exists(p)) try { Open(p, remember: false); } catch { }
        Save();
    }

    void Save()
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(_listPath)!);
            File.WriteAllText(_listPath, new JsonArray(All().Select(a => (JsonNode?)a.Home).ToArray()).Dump());
        }
        catch { /* only a convenience */ }
    }

    public JsonObject Info(App a) => new()
    {
        ["id"] = a.Id, ["name"] = Path.GetFileName(a.Home), ["home"] = a.Home, ["root"] = a.Root,
        ["branch"] = Git.CurrentBranch(a.Root),
        ["running"] = a.Terms.All().Count(t => t.ExitCode is null && t.Kind == "agent"),
    };

    public JsonObject List() => new()
    {
        ["projects"] = new JsonArray(All().Select(a => (JsonNode?)Info(a)).ToArray()),
        ["default"] = Default.Id,
    };
}
