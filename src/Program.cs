// agentdesk — a review-first workbench for agent-driven development.
//
// Usage: agentdesk [PROJECT_DIR] [--port N] [--no-open] [--bind ADDR] [--allow-host HOST:PORT]
//
// Starts a local web UI (Kestrel) on 127.0.0.1 behind a random token and opens the browser.
using System.Diagnostics;
using System.Net;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace AgentDesk;

public static class Program
{
    static string Version => typeof(Program).Assembly.GetName().Version?.ToString(3) ?? "0";

    static void Usage()
    {
        Console.WriteLine($"""
agentdesk {Version}

Usage: agentdesk [PROJECT_DIR] [--port N] [--no-open] [--bind ADDR] [--allow-host HOST:PORT]

  PROJECT_DIR            folder to open (default: current directory)
  --port N               port to listen on (default: random free port)
  --no-open              do not launch a browser, just print the URL
  --bind ADDR            listen address (default 127.0.0.1; use 0.0.0.0 only inside a container)
  --allow-host HOST:PORT extra accepted Host header, e.g. when a container port is mapped to another host port (repeatable)
  --self-test            run the built-in tests and exit

Environment: AGENTDESK_BIND, AGENTDESK_PORT, AGENTDESK_ALLOW_HOSTS (comma separated), AGENTDESK_TOKEN (fixed token, 32+ chars), AGENTDESK_TRACE=1 (log git calls with timings)
""");
    }

    public static int Main(string[] args)
    {
        // ---- helper modes (re-launched copies of this executable) ----
        if (args.Length >= 2 && args[0] == "--pty-child")
        {
            int sep = Array.IndexOf(args, "--");
            return UnixPty.ChildMain(args[1], sep >= 0 ? args[(sep + 1)..] : []);
        }
        if (args.Length >= 3 && args[0] == "--write-todo")
        {
            // GIT_SEQUENCE_EDITOR for interactive rebases: --write-todo <prepared-todo> <git-todo-file>
            try { File.Copy(args[1], args[2], true); return 0; }
            catch (Exception e) { Console.Error.WriteLine($"agentdesk --write-todo: {e.Message}"); return 1; }
        }
        if (args.Contains("--self-test")) return SelfTest.Run();

        // ---- options ----
        string? dir = null;
        var port = int.TryParse(Environment.GetEnvironmentVariable("AGENTDESK_PORT"), out var ep) ? ep : 0;
        var open = true;
        var bind = Environment.GetEnvironmentVariable("AGENTDESK_BIND") is { Length: > 0 } eb ? eb : "127.0.0.1";
        var extraHosts = (Environment.GetEnvironmentVariable("AGENTDESK_ALLOW_HOSTS") ?? "")
            .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).ToList();
        for (int i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "-h": case "--help": Usage(); return 0;
                case "-V": case "--version": Console.WriteLine($"agentdesk {Version}"); return 0;
                case "--port" when i + 1 < args.Length && int.TryParse(args[i + 1], out var p): port = p; i++; break;
                case "--no-open": open = false; break;
                case "--bind" when i + 1 < args.Length: bind = args[++i]; break;
                case "--allow-host" when i + 1 < args.Length: extraHosts.Add(args[++i]); break;
                default:
                    if (args[i].StartsWith('-')) { Usage(); return 2; }
                    dir = args[i];
                    break;
            }
        }
        dir ??= Directory.GetCurrentDirectory();
        if (!Directory.Exists(dir)) { Console.Error.WriteLine($"not a directory: {dir}"); return 2; }
        var canon = Paths.Canonical(dir);
        var home = Git.Toplevel(canon) ?? canon; // open the repository root when pointed inside a repo

        string token;
        var envToken = Environment.GetEnvironmentVariable("AGENTDESK_TOKEN");
        if (envToken is not null)
        {
            if (envToken.Length < 32 || !envToken.All(char.IsAsciiLetterOrDigit))
            {
                Console.Error.WriteLine("AGENTDESK_TOKEN must be at least 32 alphanumeric characters");
                return 2;
            }
            token = envToken;
        }
        else token = Util.Token();

        var app = new App(home, token) { ExtraHosts = extraHosts };
        app.Store.Ensure();
        app.AddRecent(home);
        app.FollowActiveSession();

        // ---- web server ----
        var builder = WebApplication.CreateSlimBuilder(new WebApplicationOptions { Args = [] });
        builder.Logging.ClearProviders();
        builder.WebHost.ConfigureKestrel(o =>
        {
            o.AddServerHeader = false;
            o.Limits.MaxRequestBodySize = 64 * 1024 * 1024;
            var ip = bind == "localhost" ? IPAddress.Loopback : IPAddress.TryParse(bind, out var a) ? a : null;
            if (ip is null) throw new ArgumentException($"invalid --bind address '{bind}'");
            o.Listen(ip, port);
        });
        var web = builder.Build();
        web.Run(ctx => Api.Handle(ctx, app));
        try { web.StartAsync().GetAwaiter().GetResult(); }
        catch (Exception e)
        {
            Console.Error.WriteLine($"cannot listen on {bind}:{port}: {e.Message}");
            return 1;
        }
        var addr = web.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
        app.Port = new Uri(addr.Replace("0.0.0.0", "127.0.0.1").Replace("[::]", "127.0.0.1")).Port;

        var removed = app.Cleanup();
        if (removed > 0) Console.WriteLine($"cleaned up {removed} old session(s)");
        _ = Task.Run(async () =>
        {
            while (true) { await Task.Delay(TimeSpan.FromHours(6)); try { app.Cleanup(); } catch { } }
        });
        app.WatchResponses();

        var url = $"http://127.0.0.1:{app.Port}/?token={token}";
        Console.WriteLine($"agentdesk {Version} — project: {home}");
        if (bind is not ("127.0.0.1" or "localhost" or "::1"))
            Console.WriteLine($"WARNING: listening on {bind} — anyone who can reach this port and knows the token can run commands as this user.");
        Console.WriteLine($"Open: {url}");
        if (!app.ProjectSettingsTrusted())
            Console.WriteLine($"NOTE: {app.ProjectSettingsPath} is not approved yet and is ignored; review it in the UI.");
        Console.WriteLine("(Ctrl+C to quit)");
        if (open) OpenBrowser(url, app.Settings().S("browserCommand"));
        web.WaitForShutdown();
        foreach (var t in app.Terms.All()) t.Kill();
        return 0;
    }

    static void OpenBrowser(string url, string custom)
    {
        try
        {
            if (!string.IsNullOrWhiteSpace(custom))
            {
                var cmd = custom.Replace("$URL", url);
                Process.Start(OperatingSystem.IsWindows() ? new ProcessStartInfo("cmd", ["/C", cmd]) : new ProcessStartInfo("/bin/sh", ["-c", cmd]));
            }
            else if (OperatingSystem.IsMacOS()) Process.Start("open", [url]);
            else if (OperatingSystem.IsWindows()) Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            else Process.Start("xdg-open", [url]);
        }
        catch (Exception e)
        {
            Console.Error.WriteLine($"could not open a browser ({e.Message}); open the URL manually.");
        }
    }
}
