// Small helpers: time, ids, truncation, terminal text cleanup, shell quoting and variable expansion.
using System.Security.Cryptography;
using System.Text;

namespace AgentDesk;

public enum QuoteStyle { Posix, PowerShell, Cmd }

public static class Util
{
    public static long NowMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    /// RFC3339 UTC timestamp, e.g. 2026-11-30T09:25:01.121Z
    public static string Iso(long ms) => DateTimeOffset.FromUnixTimeMilliseconds(ms).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");
    public static string Now() => Iso(NowMs());

    public static string Hex(byte[] b) => Convert.ToHexString(b).ToLowerInvariant();
    public static string ShortId() => Hex(RandomNumberGenerator.GetBytes(6));
    public static string Token() => Hex(RandomNumberGenerator.GetBytes(24));
    public static string Uuid() => Guid.NewGuid().ToString("D");

    /// Ids we accept from the client for filesystem lookups (hex + dashes only).
    public static bool ValidId(string s) => !string.IsNullOrEmpty(s) && s.Length <= 64 && s.All(c => Uri.IsHexDigit(c) || c == '-');

    public static string HomeDir() => Environment.GetFolderPath(Environment.SpecialFolder.UserProfile) is { Length: > 0 } h ? h : ".";

    public static long MtimeMs(string path)
    {
        try
        {
            if (!File.Exists(path) && !Directory.Exists(path)) return 0;
            return new DateTimeOffset(File.GetLastWriteTimeUtc(path)).ToUnixTimeMilliseconds();
        }
        catch { return 0; }
    }

    /// Keep at most `max` chars from the end.
    public static string Tail(string s, int max) => s.Length <= max ? s : "[…truncated…]\n" + s[^max..];

    /// Keep at most `max` chars from the start.
    public static string Head(string s, int max) => s.Length <= max ? s : s[..max] + "\n[…truncated…]";

    /// Raw terminal output → readable text: strips escape sequences, applies CR/BS, collapses repeats.
    public static string CleanTerminalText(string raw)
    {
        var lines = new List<string>();
        var cur = new StringBuilder();
        int i = 0, n = raw.Length;
        while (i < n)
        {
            char c = raw[i++];
            switch (c)
            {
                case '\x1b':
                    if (i >= n) break;
                    char d = raw[i++];
                    if (d == '[')
                    {
                        while (i < n) { char e = raw[i++]; if (e >= '\x40' && e <= '\x7e') break; }
                    }
                    else if (d is ']' or 'P' or '_' or '^' or 'X')
                    {
                        while (i < n)
                        {
                            char e = raw[i++];
                            if (e == '\x07') break;
                            if (e == '\x1b') { i++; break; }
                        }
                    }
                    else if (d is '(' or ')' or '*' or '+') i++;
                    break;
                case '\r':
                    if (i < n && raw[i] == '\n') continue;
                    cur.Clear();
                    break;
                case '\n':
                    lines.Add(cur.ToString().TrimEnd());
                    cur.Clear();
                    break;
                case '\b':
                    if (cur.Length > 0) cur.Length--;
                    break;
                case '\t':
                    cur.Append("    ");
                    break;
                default:
                    if (c < 0x20 || c == '\x7f') break;
                    cur.Append(c);
                    break;
            }
        }
        if (cur.Length > 0) lines.Add(cur.ToString().TrimEnd());
        var output = new List<string>();
        int blank = 0;
        foreach (var l in lines)
        {
            if (l.Length == 0) { if (++blank > 1) continue; }
            else blank = 0;
            if (l.Length > 0 && output.Count > 0 && output[^1] == l) continue;
            output.Add(l);
        }
        return string.Join("\n", output);
    }

    public static QuoteStyle QuoteStyleFor(string shell0)
    {
        var s = shell0.ToLowerInvariant();
        var b = s.Split('/', '\\').Last();
        if (b.StartsWith("powershell") || b.StartsWith("pwsh")) return QuoteStyle.PowerShell;
        if (b is "cmd" or "cmd.exe") return QuoteStyle.Cmd;
        return QuoteStyle.Posix;
    }

    static bool IsPsSingle(char c) => c is '\'' or '‘' or '’' or '‚' or '‛';

    public static string Quote(string s, QuoteStyle style)
    {
        switch (style)
        {
            case QuoteStyle.Posix:
                return "'" + s.Replace("'", "'\\''") + "'";
            case QuoteStyle.PowerShell:
            {
                var o = new StringBuilder("'");
                foreach (var c in s) { o.Append(c); if (IsPsSingle(c)) o.Append(c); }
                return o.Append('\'').ToString();
            }
            default:
            {
                // cmd.exe cannot carry newlines inside one argument: flatten them.
                var flat = s.Replace("\r\n", " ").Replace('\n', ' ').Replace('\r', ' ');
                return "\"" + flat.Replace("\"", "\"\"").Replace("%", "%%") + "\"";
            }
        }
    }

    enum Q { Out, Single, Double }

    /// Escape a value so a native Windows program (MSVC / Rust / Go argv parsing) receives it verbatim
    /// when PowerShell passes it on in *Legacy* argument mode (Windows PowerShell 5.1's only mode; 7.x is
    /// pinned to it by <see cref="PsPreamble"/>). Legacy mode wraps an argument containing whitespace in
    /// "…" but does not escape embedded quotes, so `say "hi"` would otherwise split into several arguments.
    public static string PsNativeEscape(string s)
    {
        var o = new StringBuilder(s.Length + 16);
        int bs = 0;
        foreach (var c in s)
        {
            if (c == '\\') { bs++; continue; }
            if (c == '"') { o.Append('\\', bs * 2 + 1).Append('"'); bs = 0; continue; }
            o.Append('\\', bs).Append(c);
            bs = 0;
        }
        o.Append('\\', bs);
        // a trailing backslash would escape the closing quote PowerShell adds around arguments with
        // whitespace (5.1 does not double it, 7.x does): end with a space instead
        if (bs > 0 && s.Any(char.IsWhiteSpace)) o.Append(' ');
        return o.ToString();
    }

    /// Prepended to every PowerShell command: makes PowerShell 7.3+ pass native arguments like 5.1 does,
    /// so <see cref="PsNativeEscape"/> is correct for both. A harmless unused variable on 5.1.
    public const string PsPreamble = "$PSNativeCommandArgumentPassing = 'Legacy'\n";

    /// Quote/escape a substituted value for the shell quoting context it lands in.
    static string QuoteIn(string val, QuoteStyle style, Q q)
    {
        if (style == QuoteStyle.PowerShell) val = PsNativeEscape(val);
        if (q == Q.Out) return Quote(val, style);
        var o = new StringBuilder(val.Length + 8);
        switch (style)
        {
            case QuoteStyle.Posix when q == Q.Double:
                foreach (var c in val) { if (c is '\\' or '$' or '`' or '"') o.Append('\\'); o.Append(c); }
                return o.ToString();
            case QuoteStyle.Posix:
                return val.Replace("'", "'\\''");
            case QuoteStyle.PowerShell when q == Q.Double:
                foreach (var c in val) { if (c is '`' or '$' or '"' or '“' or '”' or '„') o.Append('`'); o.Append(c); }
                return o.ToString();
            case QuoteStyle.PowerShell:
                foreach (var c in val) { o.Append(c); if (IsPsSingle(c)) o.Append(c); }
                return o.ToString();
            default:
                return val.Replace("\r\n", " ").Replace('\n', ' ').Replace('\r', ' ').Replace("\"", "\"\"").Replace("%", "%%");
        }
    }

    static bool IsNameChar(char c) => (c < 128 && char.IsLetterOrDigit(c)) || c == '_' || c == '-';

    /// Expand `$NAME` / `${NAME}` using `lookup`; unknown names stay (so the shell can expand e.g. `$HOME`).
    /// With a style, the template is scanned with the shell's quoting rules and every value is
    /// quoted/escaped for the context it lands in, so values can never break out into shell syntax.
    public static string ExpandVars(string template, Func<string, string?> lookup, QuoteStyle? style)
    {
        var t = template;
        var output = new StringBuilder(t.Length);
        var q = Q.Out;
        char? esc = style switch { QuoteStyle.PowerShell => '`', QuoteStyle.Posix => '\\', _ => null };
        int i = 0;
        while (i < t.Length)
        {
            char c = t[i];
            if (style is { } st)
            {
                if (esc == c && q != Q.Single && i + 1 < t.Length)
                {
                    output.Append(c).Append(t[i + 1]);
                    i += 2;
                    continue;
                }
                if (c == '\'' && q == Q.Out && st != QuoteStyle.Cmd) q = Q.Single;
                else if (c == '\'' && q == Q.Single)
                {
                    if (st == QuoteStyle.PowerShell && i + 1 < t.Length && t[i + 1] == '\'')
                    {
                        output.Append("''");
                        i += 2;
                        continue;
                    }
                    q = Q.Out;
                }
                else if (c == '"' && q == Q.Out) q = Q.Double;
                else if (c == '"' && q == Q.Double) q = Q.Out;
            }
            if (c == '$' && i + 1 < t.Length)
            {
                string name;
                int end;
                if (t[i + 1] == '{')
                {
                    int j = t.IndexOf('}', i + 2);
                    if (j >= 0) { name = t[(i + 2)..j]; end = j + 1; }
                    else { name = ""; end = i + 1; }
                }
                else
                {
                    int j = i + 1;
                    while (j < t.Length && IsNameChar(t[j])) j++;
                    while (j > i + 1 && t[j - 1] == '-') j--; // "$NAME-" = variable then a dash
                    name = t[(i + 1)..j];
                    end = j;
                }
                if (name.Length > 0 && lookup(name) is { } val)
                {
                    output.Append(style is { } s2 ? QuoteIn(val, s2, q) : val);
                    i = end;
                    continue;
                }
            }
            output.Append(c);
            i++;
        }
        return output.ToString();
    }

    /// Remove every reference to `$NAME` (incl. quoted forms), e.g. to run an agent without a prompt.
    public static string RemoveVar(string template, string name)
    {
        var s = template;
        foreach (var q in new[] { "\"", "'" })
            s = s.Replace($"{q}${name}{q}", "").Replace($"{q}${{{name}}}{q}", "");
        s = s.Replace($"${{{name}}}", "");
        var pat = "$" + name;
        var sb = new StringBuilder();
        int pos = 0;
        while (true)
        {
            int k = s.IndexOf(pat, pos, StringComparison.Ordinal);
            if (k < 0) break;
            int after = k + pat.Length;
            bool boundary = after >= s.Length || !(char.IsAsciiLetterOrDigit(s[after]) || s[after] == '_');
            sb.Append(s, pos, k - pos);
            if (!boundary) sb.Append(pat);
            pos = after;
        }
        sb.Append(s, pos, s.Length - pos);
        return string.Join(" ", sb.ToString().Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
    }

    /// Windows CreateProcess command-line quoting for one argument (MSVCRT rules).
    public static string QuoteWinArg(string a)
    {
        if (a.Length > 0 && a.IndexOfAny([' ', '\t', '"', '\n', '\v']) < 0) return a;
        var s = new StringBuilder("\"");
        int bs = 0;
        foreach (var c in a)
        {
            if (c == '\\') bs++;
            else if (c == '"') { s.Append('\\', bs * 2 + 1).Append('"'); bs = 0; }
            else { s.Append('\\', bs).Append(c); bs = 0; }
        }
        s.Append('\\', bs * 2).Append('"');
        return s.ToString();
    }

    /// Path string usable inside a POSIX shell command run by git (also Git-for-Windows' sh).
    public static string ShPath(string p) => Quote(p.Replace('\\', '/'), QuoteStyle.Posix);

    public static string WriteAtomic(string path, string text)
    {
        var tmp = path + ".tmp-" + ShortId();
        File.WriteAllText(tmp, text);
        File.Move(tmp, path, overwrite: true);
        return path;
    }
}
