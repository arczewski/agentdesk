// Terminal sessions backed by PTYs, plus the event hub that streams their output
// (and other notifications) to the browser over a single SSE connection.
using System.Text.Json.Nodes;
using System.Threading.Channels;

namespace AgentDesk;

public sealed class Hub
{
    readonly List<Channel<string>> _subs = [];

    public ChannelReader<string> Subscribe(out Action unsubscribe)
    {
        var ch = Channel.CreateUnbounded<string>(new UnboundedChannelOptions { SingleReader = true });
        lock (_subs) _subs.Add(ch);
        unsubscribe = () => { lock (_subs) _subs.Remove(ch); ch.Writer.TryComplete(); };
        return ch.Reader;
    }

    public void Send(JsonNode ev)
    {
        var s = ev.Dump();
        lock (_subs) foreach (var c in _subs) c.Writer.TryWrite(s);
    }
}

public sealed record SpawnOpts(
    string Title, string Kind, string Display, IReadOnlyList<string> Argv, string Cwd,
    IDictionary<string, string> Env, int Cols, int Rows, string? Log = null, (string Sid, long Round)? Session = null);

public sealed class Term
{
    const int RingCap = 2 * 1024 * 1024;
    readonly object _ring = new();
    readonly byte[] _buf = new byte[RingCap];
    int _start, _len;
    long _total;
    readonly object _writeLock = new();
    FileStream? _log;
    volatile bool _readerDone;

    public required string Id { get; init; }
    public required string Title { get; init; }
    public required string Kind { get; init; }
    public required string Display { get; init; }
    public required string Cwd { get; init; }
    public (string Sid, long Round)? Session { get; init; }
    public long Started { get; } = Util.NowMs();
    public IPtyProcess Proc { get; set; } = null!;
    public int? ExitCode { get; private set; }

    public void Write(byte[] data)
    {
        lock (_writeLock) { Proc.Input.Write(data); Proc.Input.Flush(); }
    }

    public void Resize(int cols, int rows) => Proc.Resize(Math.Max(2, cols), Math.Max(2, rows));

    public void Kill() { if (ExitCode is null) Proc.Kill(); }

    public (byte[] Data, long End) Snapshot()
    {
        lock (_ring)
        {
            var output = new byte[_len];
            int first = Math.Min(_len, RingCap - _start);
            Array.Copy(_buf, _start, output, 0, first);
            Array.Copy(_buf, 0, output, first, _len - first);
            return (output, _total);
        }
    }

    long Append(ReadOnlySpan<byte> chunk)
    {
        lock (_ring)
        {
            long seq = _total;
            foreach (var b in chunk)
            {
                int pos = (_start + _len) % RingCap;
                _buf[pos] = b;
                if (_len < RingCap) _len++;
                else _start = (_start + 1) % RingCap;
            }
            _total += chunk.Length;
            return seq;
        }
    }

    public JsonObject Info() => new()
    {
        ["id"] = Id, ["title"] = Title, ["kind"] = Kind, ["command"] = Display, ["cwd"] = Cwd, ["started"] = Started,
        ["pid"] = Proc?.Pid ?? 0, ["exitCode"] = ExitCode, ["running"] = ExitCode is null,
        ["session"] = Session?.Sid, ["round"] = Session?.Round,
    };

    internal void Start(Hub hub, string? logPath, Action<Term, int>? onExit)
    {
        if (logPath != null)
        {
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(logPath)!);
                _log = new FileStream(logPath, FileMode.Append, FileAccess.Write, FileShare.ReadWrite);
            }
            catch { _log = null; }
        }
        var reader = new Thread(() =>
        {
            var buf = new byte[64 * 1024];
            while (true)
            {
                int n;
                try { n = Proc.Output.Read(buf, 0, buf.Length); }
                catch { break; } // EIO once the child is gone (Linux)
                if (n <= 0) break;
                var chunk = buf.AsSpan(0, n);
                var seq = Append(chunk);
                try { _log?.Write(chunk); _log?.Flush(); } catch { }
                hub.Send(new JsonObject { ["type"] = "term-out", ["id"] = Id, ["seq"] = seq, ["data"] = Convert.ToBase64String(chunk) });
            }
            _readerDone = true;
        }) { IsBackground = true, Name = "pty-read-" + Id };
        reader.Start();
        var waiter = new Thread(() =>
        {
            int code;
            try { code = Proc.WaitForExit(); } catch { code = -1; }
            for (int i = 0; i < 40 && !_readerDone; i++) Thread.Sleep(25);
            ExitCode = code;
            try { _log?.Flush(); _log?.Dispose(); } catch { }
            hub.Send(new JsonObject { ["type"] = "term-exit", ["id"] = Id, ["code"] = code });
            try { onExit?.Invoke(this, code); } catch (Exception e) { Console.Error.WriteLine($"on-exit handler failed: {e.Message}"); }
        }) { IsBackground = true, Name = "pty-wait-" + Id };
        waiter.Start();
    }
}

public sealed class Terms
{
    readonly List<Term> _list = [];

    public Term? Get(string id) { lock (_list) return _list.FirstOrDefault(t => t.Id == id); }
    public List<Term> All() { lock (_list) return [.. _list]; }

    public void Remove(string id)
    {
        var t = Get(id);
        t?.Kill();
        lock (_list) _list.RemoveAll(x => x.Id == id);
    }

    public Term Spawn(Hub hub, SpawnOpts o, Action<Term, int>? onExit = null)
    {
        var env = new Dictionary<string, string>(o.Env)
        {
            ["TERM"] = "xterm-256color",
            ["COLORTERM"] = "truecolor",
            ["AGENTDESK"] = "1",
        };
        var proc = Pty.Spawn(o.Argv, o.Cwd, env, o.Cols, o.Rows);
        var term = new Term { Id = Util.ShortId(), Title = o.Title, Kind = o.Kind, Display = o.Display, Cwd = o.Cwd, Session = o.Session, Proc = proc };
        lock (_list) _list.Add(term);
        hub.Send(new JsonObject { ["type"] = "term-new", ["term"] = term.Info() });
        term.Start(hub, o.Log, onExit);
        return term;
    }
}
