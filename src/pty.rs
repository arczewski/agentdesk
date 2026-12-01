//! Pseudo-terminal spawning without external crates.
//! Unix: posix_openpt + setsid/TIOCSCTTY.  Windows: ConPTY (CreatePseudoConsole).

use std::fs::File;
use std::io;
use std::path::Path;
use std::sync::Arc;

pub trait PtyHandle: Send + Sync {
    fn resize(&self, cols: u16, rows: u16);
    fn kill(&self);
    /// Blocks until the child exits; returns its exit code.
    fn wait(&self) -> i32;
    fn pid(&self) -> u32;
}

/// Returns (reader, writer, handle).
pub fn spawn(
    argv: &[String],
    cwd: &Path,
    env: &[(String, String)],
    cols: u16,
    rows: u16,
) -> io::Result<(File, File, Arc<dyn PtyHandle>)> {
    if argv.is_empty() {
        return Err(io::Error::other("empty command"));
    }
    imp::spawn(argv, cwd, env, cols.max(2), rows.max(2))
}

#[cfg(unix)]
mod imp {
    use super::PtyHandle;
    use std::ffi::CStr;
    use std::fs::{File, OpenOptions};
    use std::io;
    use std::os::raw::{c_char, c_int, c_ulong};
    use std::os::unix::fs::OpenOptionsExt;
    use std::os::unix::io::{AsRawFd, FromRawFd};
    use std::os::unix::process::{CommandExt, ExitStatusExt};
    use std::path::Path;
    use std::process::{Child, Command, Stdio};
    use std::sync::{Arc, Mutex};

    #[repr(C)]
    struct Winsize {
        ws_row: u16,
        ws_col: u16,
        ws_xpixel: u16,
        ws_ypixel: u16,
    }

    extern "C" {
        fn posix_openpt(flags: c_int) -> c_int;
        fn grantpt(fd: c_int) -> c_int;
        fn unlockpt(fd: c_int) -> c_int;
        fn ptsname(fd: c_int) -> *mut c_char;
        fn ioctl(fd: c_int, req: c_ulong, ...) -> c_int;
        fn setsid() -> c_int;
        fn kill(pid: c_int, sig: c_int) -> c_int;
        fn fcntl(fd: c_int, cmd: c_int, ...) -> c_int;
    }

    const O_RDWR: c_int = 2;
    #[cfg(target_os = "linux")]
    const O_NOCTTY: c_int = 0o400;
    #[cfg(target_os = "linux")]
    const TIOCSWINSZ: c_ulong = 0x5414;
    #[cfg(target_os = "linux")]
    const TIOCSCTTY: c_ulong = 0x540E;
    #[cfg(target_os = "macos")]
    const O_NOCTTY: c_int = 0x20000;
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    const O_NOCTTY: c_int = 0x8000; // FreeBSD/OpenBSD
    #[cfg(not(target_os = "linux"))]
    const TIOCSWINSZ: c_ulong = 0x80087467;
    #[cfg(not(target_os = "linux"))]
    const TIOCSCTTY: c_ulong = 0x20007461;
    const F_SETFD: c_int = 2;
    const FD_CLOEXEC: c_int = 1;
    const SIGHUP: c_int = 1;
    const SIGKILL: c_int = 9;

    static PTSNAME_LOCK: Mutex<()> = Mutex::new(());

    struct Handle {
        pid: i32,
        master: File,
        child: Mutex<Option<Child>>,
    }

    fn set_size(fd: c_int, cols: u16, rows: u16) {
        let ws = Winsize { ws_row: rows, ws_col: cols, ws_xpixel: 0, ws_ypixel: 0 };
        unsafe {
            ioctl(fd, TIOCSWINSZ, &ws as *const Winsize);
        }
    }

    impl PtyHandle for Handle {
        fn resize(&self, cols: u16, rows: u16) {
            set_size(self.master.as_raw_fd(), cols, rows);
        }
        fn kill(&self) {
            let pid = self.pid;
            unsafe {
                kill(-pid, SIGHUP);
                kill(pid, SIGHUP);
            }
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(1500));
                unsafe {
                    kill(-pid, SIGKILL);
                }
            });
        }
        fn wait(&self) -> i32 {
            let mut g = self.child.lock().unwrap_or_else(|e| e.into_inner());
            match g.as_mut().map(|c| c.wait()) {
                Some(Ok(st)) => st.code().unwrap_or_else(|| 128 + st.signal().unwrap_or(0)),
                _ => -1,
            }
        }
        fn pid(&self) -> u32 {
            self.pid as u32
        }
    }

    pub fn spawn(
        argv: &[String],
        cwd: &Path,
        env: &[(String, String)],
        cols: u16,
        rows: u16,
    ) -> io::Result<(File, File, Arc<dyn PtyHandle>)> {
        unsafe {
            let m = posix_openpt(O_RDWR | O_NOCTTY);
            if m < 0 {
                return Err(io::Error::last_os_error());
            }
            let master = File::from_raw_fd(m);
            fcntl(m, F_SETFD, FD_CLOEXEC);
            if grantpt(m) != 0 || unlockpt(m) != 0 {
                return Err(io::Error::last_os_error());
            }
            let name = {
                let _g = PTSNAME_LOCK.lock();
                let p = ptsname(m);
                if p.is_null() {
                    return Err(io::Error::last_os_error());
                }
                CStr::from_ptr(p).to_string_lossy().into_owned()
            };
            let slave = OpenOptions::new().read(true).write(true).custom_flags(O_NOCTTY).open(&name)?;
            set_size(m, cols, rows);

            let mut cmd = Command::new(&argv[0]);
            cmd.args(&argv[1..]).current_dir(cwd);
            for (k, v) in env {
                cmd.env(k, v);
            }
            cmd.stdin(Stdio::from(slave.try_clone()?));
            cmd.stdout(Stdio::from(slave.try_clone()?));
            cmd.stderr(Stdio::from(slave));
            cmd.pre_exec(|| {
                if setsid() < 0 {
                    return Err(io::Error::last_os_error());
                }
                ioctl(0, TIOCSCTTY, 0 as c_int);
                Ok(())
            });
            let child = cmd.spawn()?;
            drop(cmd); // closes the parent's copies of the slave fd
            let pid = child.id() as i32;
            let reader = master.try_clone()?;
            let writer = master.try_clone()?;
            Ok((reader, writer, Arc::new(Handle { pid, master, child: Mutex::new(Some(child)) })))
        }
    }
}

#[cfg(windows)]
mod imp {
    use super::PtyHandle;
    use std::ffi::c_void;
    use std::fs::File;
    use std::io;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::FromRawHandle;
    use std::path::Path;
    use std::ptr::{null, null_mut};
    use std::sync::{Arc, Mutex};

    type HANDLE = *mut c_void;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct COORD {
        x: i16,
        y: i16,
    }

    #[repr(C)]
    struct STARTUPINFOW {
        cb: u32,
        lp_reserved: *mut u16,
        lp_desktop: *mut u16,
        lp_title: *mut u16,
        dw_x: u32,
        dw_y: u32,
        dw_x_size: u32,
        dw_y_size: u32,
        dw_x_count_chars: u32,
        dw_y_count_chars: u32,
        dw_fill_attribute: u32,
        dw_flags: u32,
        w_show_window: u16,
        cb_reserved2: u16,
        lp_reserved2: *mut u8,
        h_std_input: HANDLE,
        h_std_output: HANDLE,
        h_std_error: HANDLE,
    }

    #[repr(C)]
    struct STARTUPINFOEXW {
        startup_info: STARTUPINFOW,
        lp_attribute_list: *mut c_void,
    }

    #[repr(C)]
    struct PROCESS_INFORMATION {
        h_process: HANDLE,
        h_thread: HANDLE,
        dw_process_id: u32,
        dw_thread_id: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreatePipe(r: *mut HANDLE, w: *mut HANDLE, attrs: *mut c_void, size: u32) -> i32;
        fn CreatePseudoConsole(size: COORD, input: HANDLE, output: HANDLE, flags: u32, out: *mut HANDLE) -> i32;
        fn ResizePseudoConsole(h: HANDLE, size: COORD) -> i32;
        fn ClosePseudoConsole(h: HANDLE);
        fn InitializeProcThreadAttributeList(list: *mut c_void, count: u32, flags: u32, size: *mut usize) -> i32;
        fn UpdateProcThreadAttribute(
            list: *mut c_void,
            flags: u32,
            attr: usize,
            value: *mut c_void,
            size: usize,
            prev: *mut c_void,
            ret: *mut usize,
        ) -> i32;
        fn DeleteProcThreadAttributeList(list: *mut c_void);
        fn CreateProcessW(
            app: *const u16,
            cmd: *mut u16,
            pattr: *mut c_void,
            tattr: *mut c_void,
            inherit: i32,
            flags: u32,
            env: *mut c_void,
            cwd: *const u16,
            si: *mut STARTUPINFOW,
            pi: *mut PROCESS_INFORMATION,
        ) -> i32;
        fn WaitForSingleObject(h: HANDLE, ms: u32) -> u32;
        fn GetExitCodeProcess(h: HANDLE, code: *mut u32) -> i32;
        fn TerminateProcess(h: HANDLE, code: u32) -> i32;
        fn CloseHandle(h: HANDLE) -> i32;
    }

    const EXTENDED_STARTUPINFO_PRESENT: u32 = 0x0008_0000;
    const CREATE_UNICODE_ENVIRONMENT: u32 = 0x0000_0400;
    const PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE: usize = 0x0002_0016;
    const STARTF_USESTDHANDLES: u32 = 0x100;
    const INFINITE: u32 = 0xFFFF_FFFF;

    struct Handle {
        hpc: Mutex<usize>, // 0 once closed
        process: usize,
        pid: u32,
    }

    impl Handle {
        fn close_pc(&self) {
            let mut g = self.hpc.lock().unwrap_or_else(|e| e.into_inner());
            if *g != 0 {
                unsafe { ClosePseudoConsole(*g as HANDLE) };
                *g = 0;
            }
        }
    }

    impl Drop for Handle {
        fn drop(&mut self) {
            self.close_pc();
            unsafe { CloseHandle(self.process as HANDLE) };
        }
    }

    impl PtyHandle for Handle {
        fn resize(&self, cols: u16, rows: u16) {
            let g = self.hpc.lock().unwrap_or_else(|e| e.into_inner());
            if *g != 0 {
                unsafe { ResizePseudoConsole(*g as HANDLE, COORD { x: cols as i16, y: rows as i16 }) };
            }
        }
        fn kill(&self) {
            unsafe { TerminateProcess(self.process as HANDLE, 1) };
            self.close_pc();
        }
        fn wait(&self) -> i32 {
            let mut code: u32 = 0;
            unsafe {
                WaitForSingleObject(self.process as HANDLE, INFINITE);
                GetExitCodeProcess(self.process as HANDLE, &mut code);
            }
            // Closing the pseudo console flushes and ends the output pipe.
            self.close_pc();
            code as i32
        }
        fn pid(&self) -> u32 {
            self.pid
        }
    }

    fn wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    fn env_block(extra: &[(String, String)]) -> Vec<u16> {
        let mut vars: Vec<(String, String)> = std::env::vars().collect();
        for (k, v) in extra {
            vars.retain(|(kk, _)| !kk.eq_ignore_ascii_case(k));
            vars.push((k.clone(), v.clone()));
        }
        vars.sort_by(|a, b| a.0.to_uppercase().cmp(&b.0.to_uppercase()));
        let mut out: Vec<u16> = Vec::new();
        for (k, v) in vars {
            out.extend(std::ffi::OsStr::new(&format!("{}={}", k, v)).encode_wide());
            out.push(0);
        }
        out.push(0);
        out
    }

    pub fn spawn(
        argv: &[String],
        cwd: &Path,
        env: &[(String, String)],
        cols: u16,
        rows: u16,
    ) -> io::Result<(File, File, Arc<dyn PtyHandle>)> {
        unsafe {
            let (mut in_r, mut in_w, mut out_r, mut out_w): (HANDLE, HANDLE, HANDLE, HANDLE) =
                (null_mut(), null_mut(), null_mut(), null_mut());
            if CreatePipe(&mut in_r, &mut in_w, null_mut(), 0) == 0 {
                return Err(io::Error::last_os_error());
            }
            if CreatePipe(&mut out_r, &mut out_w, null_mut(), 0) == 0 {
                let e = io::Error::last_os_error();
                CloseHandle(in_r);
                CloseHandle(in_w);
                return Err(e);
            }
            let mut hpc: HANDLE = null_mut();
            let hr = CreatePseudoConsole(COORD { x: cols as i16, y: rows as i16 }, in_r, out_w, 0, &mut hpc);
            CloseHandle(in_r);
            CloseHandle(out_w);
            if hr < 0 {
                CloseHandle(in_w);
                CloseHandle(out_r);
                return Err(io::Error::other(format!(
                    "CreatePseudoConsole failed (0x{:08x}); Windows 10 1809+ is required",
                    hr
                )));
            }
            let fail = |e: io::Error| -> io::Error {
                ClosePseudoConsole(hpc);
                CloseHandle(in_w);
                CloseHandle(out_r);
                e
            };
            let mut size: usize = 0;
            InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut size);
            let mut attr_buf: Vec<u64> = vec![0; size / 8 + 1];
            let list = attr_buf.as_mut_ptr() as *mut c_void;
            if InitializeProcThreadAttributeList(list, 1, 0, &mut size) == 0 {
                return Err(fail(io::Error::last_os_error()));
            }
            if UpdateProcThreadAttribute(
                list,
                0,
                PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                hpc,
                std::mem::size_of::<HANDLE>(),
                null_mut(),
                null_mut(),
            ) == 0
            {
                let e = io::Error::last_os_error();
                DeleteProcThreadAttributeList(list);
                return Err(fail(e));
            }
            let mut si: STARTUPINFOEXW = std::mem::zeroed();
            si.startup_info.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
            si.startup_info.dw_flags = STARTF_USESTDHANDLES;
            si.lp_attribute_list = list;
            let cmdline_s: Vec<String> = argv.iter().map(|a| crate::util::quote_win_arg(a)).collect();
            let mut cmdline = wide(&cmdline_s.join(" "));
            let cwd_w: Vec<u16> = cwd.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
            let mut envb = env_block(env);
            let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
            let ok = CreateProcessW(
                null(),
                cmdline.as_mut_ptr(),
                null_mut(),
                null_mut(),
                0,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                envb.as_mut_ptr() as *mut c_void,
                cwd_w.as_ptr(),
                &mut si.startup_info,
                &mut pi,
            );
            DeleteProcThreadAttributeList(list);
            drop(attr_buf);
            if ok == 0 {
                return Err(fail(io::Error::last_os_error()));
            }
            CloseHandle(pi.h_thread);
            let reader = File::from_raw_handle(out_r as _);
            let writer = File::from_raw_handle(in_w as _);
            Ok((
                reader,
                writer,
                Arc::new(Handle { hpc: Mutex::new(hpc as usize), process: pi.h_process as usize, pid: pi.dw_process_id }),
            ))
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::io::Read;
    #[test]
    fn echo_through_pty() {
        let (mut r, _w, h) = super::spawn(
            &["/bin/sh".into(), "-c".into(), "printf hello; exit 3".into()],
            std::path::Path::new("/"),
            &[],
            80,
            24,
        )
        .unwrap();
        // Read concurrently: BSD ttys block close() until output is drained.
        let reader = std::thread::spawn(move || {
            let mut out = Vec::new();
            let mut buf = [0u8; 1024];
            loop {
                match r.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => out.extend_from_slice(&buf[..n]),
                }
                if String::from_utf8_lossy(&out).contains("hello") {
                    break;
                }
            }
            out
        });
        let code = h.wait();
        let out = reader.join().unwrap();
        assert_eq!(code, 3);
        assert!(String::from_utf8_lossy(&out).contains("hello"));
    }
}
