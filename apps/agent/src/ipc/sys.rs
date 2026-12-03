use std::io;
use std::os::unix::io::AsRawFd;

extern "C" {
    fn geteuid() -> u32;
    fn getuid() -> u32;
    fn flock(fd: std::os::raw::c_int, operation: std::os::raw::c_int) -> std::os::raw::c_int;
    fn pipe(fds: *mut std::os::raw::c_int) -> std::os::raw::c_int;
    fn write(fd: std::os::raw::c_int, buf: *const std::os::raw::c_void, count: usize) -> isize;
    fn read(fd: std::os::raw::c_int, buf: *mut std::os::raw::c_void, count: usize) -> isize;
    fn close(fd: std::os::raw::c_int) -> std::os::raw::c_int;
    fn signal(sig: std::os::raw::c_int, handler: usize) -> usize;
    fn kill(pid: std::os::raw::c_int, sig: std::os::raw::c_int) -> std::os::raw::c_int;
    fn fcntl(
        fd: std::os::raw::c_int,
        cmd: std::os::raw::c_int,
        arg: std::os::raw::c_int,
    ) -> std::os::raw::c_int;
}

#[cfg(any(
    target_os = "macos",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd",
    target_os = "dragonfly"
))]
extern "C" {
    fn getpeereid(
        fildes: std::os::raw::c_int,
        euid: *mut u32,
        egid: *mut u32,
    ) -> std::os::raw::c_int;
}

#[cfg(target_os = "linux")]
extern "C" {
    fn getsockopt(
        sockfd: std::os::raw::c_int,
        level: std::os::raw::c_int,
        optname: std::os::raw::c_int,
        optval: *mut std::os::raw::c_void,
        optlen: *mut u32,
    ) -> std::os::raw::c_int;
}

pub const LOCK_EX: std::os::raw::c_int = 2;
pub const LOCK_NB: std::os::raw::c_int = 4;
pub const LOCK_UN: std::os::raw::c_int = 8;

pub const SIGINT: std::os::raw::c_int = 2;
pub const SIGTERM: std::os::raw::c_int = 15;
pub const SIG_DFL: usize = 0;

pub const F_GETFL: std::os::raw::c_int = 3;
pub const F_SETFL: std::os::raw::c_int = 4;

#[cfg(any(
    target_os = "macos",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd",
    target_os = "dragonfly"
))]
pub const O_NONBLOCK: std::os::raw::c_int = 0x0004;

// Linux <asm-generic/fcntl.h> defines O_NONBLOCK as octal 04000 (0x0800), unlike BSD/macOS (4).
#[cfg(target_os = "linux")]
pub const O_NONBLOCK: std::os::raw::c_int = 0o4000;

#[cfg(not(any(
    target_os = "macos",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd",
    target_os = "dragonfly",
    target_os = "linux"
)))]
compile_error!("Unsupported Unix platform for ShadowShield IPC sys constants");

pub fn create_pipe() -> io::Result<(std::os::raw::c_int, std::os::raw::c_int)> {
    let mut fds = [0 as std::os::raw::c_int; 2];
    let res = unsafe { pipe(fds.as_mut_ptr()) };
    if res == 0 {
        Ok((fds[0], fds[1]))
    } else {
        Err(io::Error::last_os_error())
    }
}

pub fn close_fd(fd: std::os::raw::c_int) -> io::Result<()> {
    let res = unsafe { close(fd) };
    if res == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

pub fn raw_write(fd: std::os::raw::c_int, buf: &[u8]) -> isize {
    unsafe { write(fd, buf.as_ptr() as *const _, buf.len()) }
}

pub fn raw_read(fd: std::os::raw::c_int, buf: &mut [u8]) -> isize {
    unsafe { read(fd, buf.as_mut_ptr() as *mut _, buf.len()) }
}

pub fn register_signal_handler(
    sig: std::os::raw::c_int,
    handler: extern "C" fn(std::os::raw::c_int),
) {
    unsafe {
        signal(sig, handler as usize);
    }
}

pub fn restore_default_signal_handler(sig: std::os::raw::c_int) {
    unsafe {
        signal(sig, SIG_DFL);
    }
}

pub fn set_nonblocking(fd: std::os::raw::c_int) -> io::Result<()> {
    let flags = unsafe { fcntl(fd, F_GETFL, 0) };
    if flags < 0 {
        return Err(io::Error::last_os_error());
    }
    let res = unsafe { fcntl(fd, F_SETFL, flags | O_NONBLOCK) };
    if res < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub fn send_signal(pid: std::os::raw::c_int, sig: std::os::raw::c_int) -> io::Result<()> {
    let res = unsafe { kill(pid, sig) };
    if res == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(any(
    target_os = "macos",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd",
    target_os = "dragonfly"
))]
pub fn peer_credentials<F: AsRawFd>(fd: &F) -> io::Result<(u32, u32)> {
    let mut euid: u32 = 0;
    let mut egid: u32 = 0;
    let res = unsafe { getpeereid(fd.as_raw_fd(), &mut euid, &mut egid) };
    if res == 0 {
        Ok((euid, egid))
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(target_os = "linux")]
pub fn peer_credentials<F: AsRawFd>(fd: &F) -> io::Result<(u32, u32)> {
    #[repr(C)]
    struct LinuxUcred {
        pid: std::os::raw::c_int,
        uid: u32,
        gid: u32,
    }
    const SOL_SOCKET: std::os::raw::c_int = 1;
    const SO_PEERCRED: std::os::raw::c_int = 17;

    let mut cred = LinuxUcred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut len = std::mem::size_of::<LinuxUcred>() as u32;
    let res = unsafe {
        getsockopt(
            fd.as_raw_fd(),
            SOL_SOCKET,
            SO_PEERCRED,
            (&mut cred as *mut LinuxUcred).cast(),
            &mut len,
        )
    };
    if res == 0 && len as usize == std::mem::size_of::<LinuxUcred>() {
        Ok((cred.uid, cred.gid))
    } else if res == 0 {
        Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Unexpected SO_PEERCRED length",
        ))
    } else {
        Err(io::Error::last_os_error())
    }
}

pub fn current_euid() -> u32 {
    unsafe { geteuid() }
}

pub fn current_uid() -> u32 {
    unsafe { getuid() }
}

pub fn file_lock<F: AsRawFd>(fd: &F, operation: std::os::raw::c_int) -> io::Result<()> {
    let res = unsafe { flock(fd.as_raw_fd(), operation) };
    if res == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::net::UnixStream;

    #[test]
    fn peer_credentials_matches_current_euid_and_nonblocking_works() {
        let (a, _b) = UnixStream::pair().expect("unix pair");
        let (euid, _egid) = peer_credentials(&a).expect("peer credentials");
        assert_eq!(euid, current_euid());

        let (rfd, wfd) = create_pipe().expect("pipe");
        let nb_res = set_nonblocking(wfd);
        let _ = close_fd(rfd);
        let _ = close_fd(wfd);
        nb_res.expect("set_nonblocking should succeed");
    }
}
