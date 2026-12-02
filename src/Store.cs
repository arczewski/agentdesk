// Session storage under <project>/.agentdesk/sessions/<guid>/
//   session.json          – metadata, comments (with status history), rounds
//   events.jsonl          – append-only audit log of everything that happened
//   round-N.prompt.md     – exact prompt sent to the agent
//   round-N.command.txt   – exact command line executed
//   round-N.terminal.log  – raw terminal output
//   round-N.response.json – what the agent wrote back
using System.Text.Json.Nodes;

namespace AgentDesk;

public sealed class Store(string dir)
{
    string _dir = dir;
    readonly object _gate = new();

    public string Dir { get { lock (_gate) return _dir; } set { lock (_gate) _dir = value; } }
    public string SessionsDir => Path.Combine(Dir, "sessions");

    public void Ensure()
    {
        Directory.CreateDirectory(SessionsDir);
        var gi = Path.Combine(Dir, ".gitignore");
        var cur = File.Exists(gi) ? File.ReadAllText(gi) : "";
        if (cur.Length == 0)
            File.WriteAllText(gi, "# agentdesk: settings.json is meant to be shared; sessions/state/tmp are local\nsessions/\nstate.json\ntmp/\n");
        else if (!cur.Split('\n').Any(l => l.Trim() == "tmp/"))
            File.WriteAllText(gi, cur + (cur.EndsWith('\n') ? "" : "\n") + "tmp/\n");
    }

    public string SessionDir(string id)
    {
        if (!Util.ValidId(id)) throw new UserError("invalid session id");
        return Path.Combine(SessionsDir, id);
    }

    public JsonObject Load(string id)
    {
        var p = Path.Combine(SessionDir(id), "session.json");
        if (!File.Exists(p)) throw new UserError($"session {id} not found");
        return J.Parse(File.ReadAllText(p)) as JsonObject ?? throw new UserError($"session {id} is corrupt");
    }

    public void Save(JsonObject s)
    {
        var dir = SessionDir(s.S("id"));
        Directory.CreateDirectory(dir);
        s["updated"] = Util.Now();
        Util.WriteAtomic(Path.Combine(dir, "session.json"), s.DumpPretty());
    }

    public void Event(string id, JsonObject ev)
    {
        try
        {
            var dir = SessionDir(id);
            Directory.CreateDirectory(dir);
            ev["at"] = Util.Now();
            File.AppendAllText(Path.Combine(dir, "events.jsonl"), ev.Dump() + "\n");
        }
        catch { /* best effort */ }
    }

    public JsonArray Events(string id)
    {
        var p = Path.Combine(SessionDir(id), "events.jsonl");
        if (!File.Exists(p)) return [];
        return new JsonArray(File.ReadAllLines(p).Select(J.Parse).Where(x => x is not null).ToArray());
    }

    public JsonObject Create(string kind, string title, JsonObject extra)
    {
        var id = Util.Uuid();
        var now = Util.Now();
        var s = new JsonObject
        {
            ["id"] = id, ["kind"] = kind, ["title"] = title, ["status"] = "active",
            ["created"] = now, ["updated"] = now, ["comments"] = new JsonArray(), ["rounds"] = new JsonArray(),
        };
        foreach (var (k, v) in extra) s[k] = v?.DeepClone();
        Save(s);
        Event(id, new JsonObject { ["type"] = "session-created", ["kind"] = kind, ["title"] = title, ["data"] = extra.DeepClone() });
        return s;
    }

    public List<JsonObject> List()
    {
        var output = new List<JsonObject>();
        if (Directory.Exists(SessionsDir))
            foreach (var d in Directory.GetDirectories(SessionsDir))
            {
                var p = Path.Combine(d, "session.json");
                if (File.Exists(p) && J.Parse(File.ReadAllText(p)) is JsonObject o) output.Add(o);
            }
        return output.OrderByDescending(s => s.S("updated"), StringComparer.Ordinal).ToList();
    }

    /// Number for the next round: one past the highest existing one (rounds can be deleted, so not count + 1;
    /// a reused number would overwrite or mix up the old round's files).
    /// A new comment on a file reopens it for review: drop its reviewed mark.
    public static void Unreview(JsonNode session, string file)
    {
        if (file.Length > 0 && session["reviewed"] is JsonObject m) m.Remove(file);
    }

    public static long NextRound(JsonNode session) =>
        session["rounds"].Items().Select(r => r.L("n")).DefaultIfEmpty(0).Max() + 1;

    public string? ReadFile(string id, string name)
    {
        if (name.Contains('/') || name.Contains('\\') || name.Contains("..")) return null;
        var p = Path.Combine(SessionDir(id), name);
        return File.Exists(p) ? File.ReadAllText(p) : null;
    }

    /// Delete sessions not updated for `days` days. Returns the number removed.
    public int Cleanup(long days, IEnumerable<string> keep)
    {
        if (days <= 0 || !Directory.Exists(SessionsDir)) return 0;
        var cutoff = DateTime.UtcNow - TimeSpan.FromDays(days);
        var keepSet = keep.ToHashSet();
        int n = 0;
        foreach (var d in Directory.GetDirectories(SessionsDir))
        {
            var name = Path.GetFileName(d);
            if (!Util.ValidId(name) || keepSet.Contains(name)) continue;
            var f = Path.Combine(d, "session.json");
            if (!File.Exists(f)) continue;
            if (File.GetLastWriteTimeUtc(f) < cutoff)
            {
                try { Directory.Delete(d, true); n++; } catch { }
            }
        }
        return n;
    }

    public JsonObject State() => Config.Load(Path.Combine(Dir, "state.json"));

    public void SetState(string k, JsonNode? v)
    {
        var s = State();
        s[k] = v?.DeepClone();
        Config.Save(Path.Combine(Dir, "state.json"), s);
    }
}

/// An error whose message is shown to the user (HTTP 400).
public sealed class UserError(string message) : Exception(message);
