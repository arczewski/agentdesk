// Small helpers over System.Text.Json.Nodes (JsonObject keeps insertion order).
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentDesk;

public static class J
{
    public static readonly JsonSerializerOptions Compact = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    public static readonly JsonSerializerOptions Indented = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping, WriteIndented = true, IndentSize = 2 };

    public static JsonNode? Parse(string s)
    {
        try { return JsonNode.Parse(s, documentOptions: new JsonDocumentOptions { MaxDepth = 256 }); }
        catch { return null; }
    }

    public static JsonObject ParseObj(string s) => Parse(s) as JsonObject ?? new JsonObject();

    public static JsonNode? G(this JsonNode? n, string k) => n is JsonObject o && o.TryGetPropertyValue(k, out var v) ? v : null;

    public static string S(this JsonNode? n)
    {
        if (n is JsonValue v && v.GetValueKind() == JsonValueKind.String && v.TryGetValue<string>(out var s)) return s;
        return "";
    }

    public static string S(this JsonNode? n, string k) => n.G(k).S();

    public static bool IsStr(this JsonNode? n) => n is JsonValue v && v.GetValueKind() == JsonValueKind.String;

    public static long L(this JsonNode? n)
    {
        if (n is not JsonValue v) return 0;
        switch (v.GetValueKind())
        {
            case JsonValueKind.Number:
                if (v.TryGetValue<long>(out var l)) return l;
                if (v.TryGetValue<int>(out var i)) return i;
                if (v.TryGetValue<double>(out var d)) return (long)d;
                return 0;
            case JsonValueKind.String:
                return long.TryParse(v.GetValue<string>().Trim(), out var p) ? p : 0;
            case JsonValueKind.True:
                return 1;
            default:
                return 0;
        }
    }

    public static long L(this JsonNode? n, string k) => n.G(k).L();

    public static bool B(this JsonNode? n, bool d = false)
    {
        if (n is not JsonValue v) return d;
        return v.GetValueKind() switch { JsonValueKind.True => true, JsonValueKind.False => false, _ => d };
    }

    public static bool B(this JsonNode? n, string k, bool d = false) => n.G(k).B(d);

    public static bool IsObj(this JsonNode? n) => n is JsonObject;
    public static bool IsNull(this JsonNode? n) => n is null || (n is JsonValue v && v.GetValueKind() == JsonValueKind.Null);

    public static IEnumerable<JsonNode?> Items(this JsonNode? n) => n is JsonArray a ? a : Enumerable.Empty<JsonNode?>();

    public static IEnumerable<KeyValuePair<string, JsonNode?>> Entries(this JsonNode? n) =>
        n is JsonObject o ? o : Enumerable.Empty<KeyValuePair<string, JsonNode?>>();

    /// True for null, blank string, empty array/object.
    public static bool IsEmpty(this JsonNode? n) => n switch
    {
        null => true,
        JsonArray a => a.Count == 0,
        JsonObject o => o.Count == 0,
        JsonValue v => v.GetValueKind() switch
        {
            JsonValueKind.Null => true,
            JsonValueKind.String => string.IsNullOrWhiteSpace(v.GetValue<string>()),
            _ => false,
        },
        _ => false,
    };

    public static bool IsScalarValue(this JsonNode? n) =>
        n is JsonValue v && v.GetValueKind() is JsonValueKind.True or JsonValueKind.False or JsonValueKind.Number;

    public static JsonNode? C(this JsonNode? n) => n?.DeepClone();

    public static JsonArray Arr(this JsonObject o, string k)
    {
        if (o[k] is JsonArray a) return a;
        var n = new JsonArray();
        o[k] = n;
        return n;
    }

    public static JsonObject Obj(this JsonObject o, string k)
    {
        if (o[k] is JsonObject x) return x;
        var n = new JsonObject();
        o[k] = n;
        return n;
    }

    public static string Dump(this JsonNode? n) => n is null ? "null" : n.ToJsonString(Compact);
    public static string DumpPretty(this JsonNode? n) => (n is null ? "null" : n.ToJsonString(Indented)) + "\n";

    public static JsonArray StrArr(IEnumerable<string> xs) => new(xs.Select(x => (JsonNode?)JsonValue.Create(x)).ToArray());

    public static List<string> StrList(this JsonNode? n) =>
        n.Items().Where(x => x.IsStr()).Select(x => x.S()).ToList();

    public static JsonArray ToJsonArray(this IEnumerable<JsonNode?> xs) => new(xs.Select(x => x?.Parent is null ? x : x.DeepClone()).ToArray());
}
