// Pseudo-terminals without external packages.
//   Unix:    posix_openpt in this process; the child is this same executable re-launched
//            in "--pty-child" mode, which does setsid + controlling tty + exec of the target.
//            (fork() is not safe inside the .NET runtime, a fresh helper process is.)
//   Windows: ConPTY (CreatePseudoConsole) via P/Invoke.
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace AgentDesk;

public interface IPtyProcess : IDisposable
{
    Stream Output { get; }
    Stream Input { get; }
    int Pid { get; }
    void Resize(int cols, int rows);
    void Kill();
    /// Blocks until the child exits; returns its exit code.
    int WaitForExit();
}

public static class Pty
{
    public static IPtyProcess Spawn(IReadOnlyList<string> argv, string cwd, IDictionary<string, string> env, int cols, int rows)
    {
        if (argv.Count == 0) throw new UserError("empty command");
        cols = Math.Max(2, cols);
        rows = Math.Max(2, rows);
        return OperatingSystem.IsWindows() ? WinPty.Spawn(argv, cwd, env, cols, rows) : UnixPty.Spawn(argv, cwd, env, cols, rows);
    }
}

/// How to re-launch this executable (apphost / single-file, or `dotnet agentdesk.dll` in development).
public static class Self
{
    public static List<string> Prefix()
    {
        var exe = Environment.ProcessPath ?? "agentdesk";
        if (Path.GetFileNameWithoutExtension(exe).Equals("dotnet", StringComparison.OrdinalIgnoreCase))
            return [exe, typeof(Self).Assembly.Location];
        return [exe];
    }
}

// ============================================================================ Unix

static unsafe class Posix
{
    static readonly bool Linux = OperatingSystem.IsLinux();
    // Apple arm64 passes variadic arguments on the stack: pad to 8 register args so the
    // real argument lands where a variadic callee (ioctl) reads it.
    static readonly bool AppleArm64 = OperatingSystem.IsMacOS() && RuntimeInformation.ProcessArchitecture == Architecture.Arm64;

    public const int O_RDWR = 2;
    public static readonly int O_NOCTTY = Linux ? 0x100 : 0x20000;
    public static readonly ulong TIOCSWINSZ = Linux ? 0x5414UL : 0x80087467UL;
    public static readonly ulong TIOCSCTTY = Linux ? 0x540EUL : 0x20007461UL;
    public static readonly ulong FIOCLEX = Linux ? 0x5451UL : 0x20006601UL;
    public static readonly int SIG_SETMASK = Linux ? 2 : 3;
    public const int SIGHUP = 1, SIGKILL = 9, SIGPIPE = 13;

    [DllImport("libc", SetLastError = true)] public static extern int posix_openpt(int flags);
    [DllImport("libc", SetLastError = true)] public static extern int grantpt(int fd);
    [DllImport("libc", SetLastError = true)] public static extern int unlockpt(int fd);
    [DllImport("libc", SetLastError = true)] public static extern IntPtr ptsname(int fd);
    [DllImport("libc", SetLastError = true)] public static extern int dup(int fd);
    [DllImport("libc", SetLastError = true)] public static extern int dup2(int fd, int fd2);
    [DllImport("libc", SetLastError = true)] public static extern int close(int fd);
    [DllImport("libc", SetLastError = true)] public static extern int setsid();
    [DllImport("libc", SetLastError = true)] public static extern int kill(int pid, int sig);
    [DllImport("libc", SetLastError = true)] public static extern IntPtr signal(int sig, IntPtr handler);
    [DllImport("libc", SetLastError = true)] public static extern int sigprocmask(int how, byte* set, byte* old);
    [DllImport("libc", SetLastError = true)] public static extern nint write(int fd, byte* buf, nint n);
    [DllImport("libc", SetLastError = true, EntryPoint = "open")] public static extern int open(string path, int flags);
    [DllImport("libc", SetLastError = true)] public static extern int execvp(string file, string?[] argv);
    [DllImport("libc", SetLastError = true)] public static extern int chdir(string path);
    [DllImport("libc", SetLastError = true, EntryPoint = "ioctl")] static extern int ioctl3(int fd, ulong req, IntPtr arg);
    [DllImport("libc", SetLastError = true, EntryPoint = "ioctl")] static extern int ioctlApple(int fd, ulong req, long r2, long r3, long r4, long r5, long r6, long r7, IntPtr arg);

    public static int Ioctl(int fd, ulong req, IntPtr arg) => AppleArm64 ? ioctlApple(fd, req, 0, 0, 0, 0, 0, 0, arg) : ioctl3(fd, req, arg);

    public static int SetSize(int fd, int cols, int rows)
    {
        ushort* ws = stackalloc ushort[4];
        ws[0] = (ushort)rows; ws[1] = (ushort)cols; ws[2] = 0; ws[3] = 0;
        return Ioctl(fd, TIOCSWINSZ, (IntPtr)ws);
    }

    public static string LastError() => new Win32Exception(Marshal.GetLastPInvokeError()).Message;

    public static void WriteStderr(string s)
    {
        var b = Encoding.UTF8.GetBytes(s);
        fixed (byte* p = b) write(2, p, b.Length);
    }
}

sealed class UnixPty : IPtyProcess
{
    static readonly object PtsnameLock = new();
    readonly Process _proc;
    readonly int _master;
    int _slave;
    public Stream Output { get; }
    public Stream Input { get; }
    public int Pid { get; }

    UnixPty(Process proc, int master, int slave, Stream output, Stream input)
    {
        _proc = proc;
        _master = master;
        _slave = slave;
        Output = output;
        Input = input;
        Pid = proc.Id;
    }

    public static IPtyProcess Spawn(IReadOnlyList<string> argv, string cwd, IDictionary<string, string> env, int cols, int rows)
    {
        int m = Posix.posix_openpt(Posix.O_RDWR | Posix.O_NOCTTY);
        if (m < 0) throw new UserError("posix_openpt failed: " + Posix.LastError());
        Posix.Ioctl(m, Posix.FIOCLEX, IntPtr.Zero); // the helper must not inherit the master
        if (Posix.grantpt(m) != 0 || Posix.unlockpt(m) != 0)
        {
            var err = Posix.LastError();
            Posix.close(m);
            throw new UserError("grantpt/unlockpt failed: " + err);
        }
        string slave;
        lock (PtsnameLock) slave = Marshal.PtrToStringUTF8(Posix.ptsname(m)) ?? throw new UserError("ptsname failed");
        // The tty is only fully set up once the slave side is open (macOS returns ENOTTY before):
        // keep our own slave fd open until the child exits so size changes and EOF behave.
        int sfd = Posix.open(slave, Posix.O_RDWR | Posix.O_NOCTTY);
        if (sfd < 0) { var err = Posix.LastError(); Posix.close(m); throw new UserError($"cannot open {slave}: {err}"); }
        Posix.Ioctl(sfd, Posix.FIOCLEX, IntPtr.Zero);
        Posix.SetSize(m, cols, rows);

        var prefix = Self.Prefix();
        var psi = new ProcessStartInfo(prefix[0]) { UseShellExecute = false, WorkingDirectory = cwd };
        foreach (var a in prefix.Skip(1)) psi.ArgumentList.Add(a);
        psi.ArgumentList.Add("--pty-child");
        psi.ArgumentList.Add(slave);
        psi.ArgumentList.Add("--");
        foreach (var a in argv) psi.ArgumentList.Add(a);
        foreach (var (k, v) in env) psi.Environment[k] = v;
        // the runtime of the helper should not print anything
        psi.Environment["DOTNET_NOLOGO"] = "1";
        Process proc;
        try { proc = Process.Start(psi)!; }
        catch (Exception e) { Posix.close(m); Posix.close(sfd); throw new UserError($"failed to start terminal helper: {e.Message}"); }
        int w = Posix.dup(m);
        Posix.Ioctl(w, Posix.FIOCLEX, IntPtr.Zero);
        var output = new FileStream(new SafeFileHandle(m, true), FileAccess.Read, 1, false);
        var input = new FileStream(new SafeFileHandle(w, true), FileAccess.Write, 1, false);
        return new UnixPty(proc, m, sfd, output, input);
    }

    public void Resize(int cols, int rows) => Posix.SetSize(_master, Math.Max(2, cols), Math.Max(2, rows));

    public void Kill()
    {
        int pid = Pid;
        Posix.kill(-pid, Posix.SIGHUP);
        Posix.kill(pid, Posix.SIGHUP);
        _ = Task.Delay(1500).ContinueWith(_ => { Posix.kill(-pid, Posix.SIGKILL); Posix.kill(pid, Posix.SIGKILL); });
    }

    public int WaitForExit()
    {
        _proc.WaitForExit();
        CloseSlave(); // lets the reader see EOF once no other process holds the tty
        return _proc.ExitCode;
    }

    void CloseSlave()
    {
        var s = Interlocked.Exchange(ref _slave, -1);
        if (s >= 0) Posix.close(s);
    }

    public void Dispose()
    {
        CloseSlave();
        try { Input.Dispose(); } catch { }
        try { Output.Dispose(); } catch { }
        _proc.Dispose();
    }

    /// Entry point of the helper process: becomes session leader, takes the pty as controlling
    /// terminal and stdio, then exec()s the target. Never returns on success.
    public static unsafe int ChildMain(string slave, string[] argv)
    {
        if (argv.Length == 0) return 127;
        // signals ignored/blocked by the runtime would survive exec(): reset them
        Posix.signal(Posix.SIGPIPE, IntPtr.Zero);
        byte* empty = stackalloc byte[128];
        for (int i = 0; i < 128; i++) empty[i] = 0;
        Posix.sigprocmask(Posix.SIG_SETMASK, empty, null);
        Posix.setsid();
        int fd = Posix.open(slave, Posix.O_RDWR);
        if (fd < 0) { Posix.WriteStderr($"agentdesk: cannot open {slave}: {Posix.LastError()}\n"); return 126; }
        Posix.Ioctl(fd, Posix.TIOCSCTTY, IntPtr.Zero);
        Posix.dup2(fd, 0);
        Posix.dup2(fd, 1);
        Posix.dup2(fd, 2);
        if (fd > 2) Posix.close(fd);
        var args = new string?[argv.Length + 1];
        Array.Copy(argv, args, argv.Length);
        Posix.execvp(argv[0], args);
        Posix.WriteStderr($"agentdesk: cannot run '{argv[0]}': {Posix.LastError()}\r\n");
        return 127;
    }
}

// ============================================================================ Windows

static class Kernel32
{
    [StructLayout(LayoutKind.Sequential)]
    public struct COORD { public short X, Y; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFO
    {
        public int cb;
        public IntPtr lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }

    public const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000, CREATE_UNICODE_ENVIRONMENT = 0x00000400, INFINITE = 0xFFFFFFFF;
    public const int STARTF_USESTDHANDLES = 0x100;
    public static readonly IntPtr PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016;

    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CreatePipe(out SafeFileHandle r, out SafeFileHandle w, IntPtr sa, int size);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern int CreatePseudoConsole(COORD size, SafeFileHandle input, SafeFileHandle output, uint flags, out IntPtr hpc);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern int ResizePseudoConsole(IntPtr hpc, COORD size);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern void ClosePseudoConsole(IntPtr hpc);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attr, IntPtr value, IntPtr size, IntPtr prev, IntPtr ret);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool CreateProcessW(string? app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetExitCodeProcess(IntPtr h, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool TerminateProcess(IntPtr h, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr h);
}

sealed class WinPty : IPtyProcess
{
    readonly object _gate = new();
    IntPtr _hpc;
    readonly IntPtr _process;
    public Stream Output { get; }
    public Stream Input { get; }
    public int Pid { get; }

    WinPty(IntPtr hpc, IntPtr process, int pid, Stream output, Stream input)
    {
        _hpc = hpc;
        _process = process;
        Pid = pid;
        Output = output;
        Input = input;
    }

    static string EnvBlock(IDictionary<string, string> extra)
    {
        var vars = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (System.Collections.DictionaryEntry e in Environment.GetEnvironmentVariables())
            vars[(string)e.Key] = (string?)e.Value ?? "";
        foreach (var (k, v) in extra) vars[k] = v;
        var sb = new StringBuilder();
        foreach (var (k, v) in vars) sb.Append(k).Append('=').Append(v).Append('\0');
        return sb.Append('\0').ToString();
    }

    public static IPtyProcess Spawn(IReadOnlyList<string> argv, string cwd, IDictionary<string, string> env, int cols, int rows)
    {
        if (!Kernel32.CreatePipe(out var inRead, out var inWrite, IntPtr.Zero, 0)) throw new Win32Exception();
        if (!Kernel32.CreatePipe(out var outRead, out var outWrite, IntPtr.Zero, 0)) throw new Win32Exception();
        int hr = Kernel32.CreatePseudoConsole(new Kernel32.COORD { X = (short)cols, Y = (short)rows }, inRead, outWrite, 0, out var hpc);
        inRead.Dispose();
        outWrite.Dispose();
        if (hr < 0)
        {
            inWrite.Dispose();
            outRead.Dispose();
            throw new UserError($"CreatePseudoConsole failed (0x{hr:x8}); Windows 10 1809+ is required");
        }
        IntPtr size = IntPtr.Zero;
        Kernel32.InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
        var list = Marshal.AllocHGlobal(size);
        var envPtr = IntPtr.Zero;
        try
        {
            if (!Kernel32.InitializeProcThreadAttributeList(list, 1, 0, ref size)) throw new Win32Exception();
            if (!Kernel32.UpdateProcThreadAttribute(list, 0, Kernel32.PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hpc, IntPtr.Size, IntPtr.Zero, IntPtr.Zero))
                throw new Win32Exception();
            var si = new Kernel32.STARTUPINFOEX();
            si.StartupInfo.cb = Marshal.SizeOf<Kernel32.STARTUPINFOEX>();
            si.StartupInfo.dwFlags = Kernel32.STARTF_USESTDHANDLES;
            si.lpAttributeList = list;
            var cmd = new StringBuilder(string.Join(" ", argv.Select(Util.QuoteWinArg)));
            envPtr = Marshal.StringToHGlobalUni(EnvBlock(env));
            if (!Kernel32.CreateProcessW(null, cmd, IntPtr.Zero, IntPtr.Zero, false,
                    Kernel32.EXTENDED_STARTUPINFO_PRESENT | Kernel32.CREATE_UNICODE_ENVIRONMENT, envPtr, cwd, ref si, out var pi))
                throw new UserError($"failed to start '{argv[0]}': {new Win32Exception().Message}");
            Kernel32.CloseHandle(pi.hThread);
            return new WinPty(hpc, pi.hProcess, pi.dwProcessId,
                new FileStream(outRead, FileAccess.Read, 1, false), new FileStream(inWrite, FileAccess.Write, 1, false));
        }
        catch
        {
            Kernel32.ClosePseudoConsole(hpc);
            inWrite.Dispose();
            outRead.Dispose();
            throw;
        }
        finally
        {
            Kernel32.DeleteProcThreadAttributeList(list);
            Marshal.FreeHGlobal(list);
            if (envPtr != IntPtr.Zero) Marshal.FreeHGlobal(envPtr);
        }
    }

    void ClosePc()
    {
        lock (_gate)
        {
            if (_hpc != IntPtr.Zero) { Kernel32.ClosePseudoConsole(_hpc); _hpc = IntPtr.Zero; }
        }
    }

    public void Resize(int cols, int rows)
    {
        lock (_gate)
            if (_hpc != IntPtr.Zero) Kernel32.ResizePseudoConsole(_hpc, new Kernel32.COORD { X = (short)cols, Y = (short)rows });
    }

    public void Kill()
    {
        Kernel32.TerminateProcess(_process, 1);
        ClosePc();
    }

    public int WaitForExit()
    {
        Kernel32.WaitForSingleObject(_process, Kernel32.INFINITE);
        Kernel32.GetExitCodeProcess(_process, out var code);
        ClosePc(); // flushes and ends the output pipe
        return (int)code;
    }

    public void Dispose()
    {
        ClosePc();
        try { Input.Dispose(); } catch { }
        try { Output.Dispose(); } catch { }
        Kernel32.CloseHandle(_process);
    }
}
