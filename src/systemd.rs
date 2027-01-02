//! Minimal systemd `sd_notify` support with zero external dependencies.

#[cfg(unix)]
use std::env;

/// Notifies systemd that this service is ready and serving requests.
pub fn notify_ready() {
    notify(&format!("READY=1\nMAINPID={}\n", std::process::id()));
}

/// Notifies systemd that service ownership moved to `new_pid` during warm handover.
pub fn notify_handover(new_pid: u32) {
    notify(&format!("MAINPID={new_pid}\nREADY=1\n"));
}

/// Sends a raw `sd_notify` payload if `NOTIFY_SOCKET` is set. Best-effort by design.
pub fn notify(state: &str) {
    #[cfg(unix)]
    {
        let Some(socket) = env::var_os("NOTIFY_SOCKET").filter(|v| !v.is_empty()) else {
            return;
        };
        let _ = send_notify(&socket, state.as_bytes());
    }
    #[cfg(not(unix))]
    {
        let _ = state;
    }
}

#[cfg(unix)]
fn send_notify(target: &std::ffi::OsStr, payload: &[u8]) -> std::io::Result<()> {
    use rustix::net::{AddressFamily, SendFlags, SocketAddrUnix, SocketType, sendto, socket};
    let raw = target.as_encoded_bytes();
    let addr = if let Some(abstract_name) = raw.strip_prefix(b"@") {
        #[cfg(target_os = "linux")]
        {
            SocketAddrUnix::new_abstract_name(abstract_name)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = abstract_name;
            return Err(std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                "abstract unix sockets are Linux-only",
            ));
        }
    } else {
        SocketAddrUnix::new(raw)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?
    };
    let sock = socket(AddressFamily::UNIX, SocketType::DGRAM, None)
        .map_err(std::io::Error::from)?;
    sendto(&sock, payload, SendFlags::empty(), &addr).map_err(std::io::Error::from)?;
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::net::UnixDatagram;

    #[test]
    fn sends_ready_and_mainpid_datagrams() {
        let dir = tempfile::tempdir().unwrap();
        let sock_path = dir.path().join("notify.sock");
        let receiver = UnixDatagram::bind(&sock_path).unwrap();
        send_notify(sock_path.as_os_str(), b"MAINPID=4242\nREADY=1\n").unwrap();
        let mut buf = [0u8; 128];
        let n = receiver.recv(&mut buf).unwrap();
        assert_eq!(&buf[..n], b"MAINPID=4242\nREADY=1\n");
    }
}
