// The web UI is embedded in the binary (web/** → manifest resources "web/<path>").
using System.Reflection;

namespace AgentDesk;

public static class Assets
{
    public sealed record Asset(string ContentType, byte[] Body);

    static readonly Dictionary<string, Asset> Files = Load();

    public static byte[] Index => Files.TryGetValue("index.html", out var a) ? a.Body : "missing index.html"u8.ToArray();

    static Dictionary<string, Asset> Load()
    {
        var asm = Assembly.GetExecutingAssembly();
        var map = new Dictionary<string, Asset>(StringComparer.Ordinal);
        foreach (var name in asm.GetManifestResourceNames())
        {
            var norm = name.Replace('\\', '/');
            if (!norm.StartsWith("web/")) continue;
            using var s = asm.GetManifestResourceStream(name)!;
            using var ms = new MemoryStream();
            s.CopyTo(ms);
            map[norm["web/".Length..]] = new Asset(ContentType(norm), ms.ToArray());
        }
        return map;
    }

    static string ContentType(string name) => Path.GetExtension(name).ToLowerInvariant() switch
    {
        ".html" => "text/html; charset=utf-8",
        ".css" => "text/css; charset=utf-8",
        ".js" => "text/javascript; charset=utf-8",
        ".svg" => "image/svg+xml",
        ".png" => "image/png",
        ".json" => "application/json",
        _ => "application/octet-stream",
    };

    /// Only exact names from the embedded set are served (no filesystem access).
    public static Asset? Get(string name) => name != "index.html" && Files.TryGetValue(name, out var a) ? a : null;
}
