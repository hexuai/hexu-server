//! Warm-handover control plane, listener fd passing (Unix `SCM_RIGHTS`), and CLI client.

use serde_json::{Value, json};
use std::{
    collections::hash_map::RandomState,
    env,
    ffi::OsString,
    fs,
    hash::{BuildHasher, Hasher},
    io,
    net::SocketAddr,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    time::timeout,
};

#[cfg(unix)]
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, OwnedFd};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(unix)]
use tokio::net::{UnixListener, UnixStream};

#[cfg(not(unix))]
use tokio::net::{TcpListener as ControlListener, TcpStream as ControlStream};

const PROTOCOL_VERSION: u32 = 1;
const RECORD_FILE: &str = "handover.json";

/// Deterministic handover lifecycle states (`updates.replacement` v1).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HandoverState {
    Idle,
    Warming,
    Ready,
    HandedOver,
    Draining,
    RolledBack,
}

impl HandoverState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Warming => "warming",
            Self::Ready => "ready",
            Self::HandedOver => "handed_over",
            Self::Draining => "draining",
            Self::RolledBack => "rolled_back",
        }
    }
}

/// Host handover capabilities negotiated strictly inside `hexu-server`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HandoverCapabilities {
    /// True on Unix when `SCM_RIGHTS` listener fd transfer is enabled.
    pub scm_rights: bool,
    /// True when event-driven single-shot warm-readiness notifications are supported.
    pub single_shot_ready: bool,
}

impl HandoverCapabilities {
    pub fn detect() -> Self {
        let scm_rights =
            cfg!(unix) && env::var("HEXU_HANDOVER_DISABLE_SCM_RIGHTS").as_deref() != Ok("1");
        Self {
            scm_rights,
            single_shot_ready: true,
        }
    }

    pub fn to_json(self) -> Value {
        json!({
            "scmRights": self.scm_rights,
            "singleShotReady": self.single_shot_ready,
        })
    }
}

/// Single-owner deterministic FSM with monotonic deadlines for warm handover.
#[derive(Debug)]
pub struct HandoverFsm {
    state: HandoverState,
    seq: u64,
    capabilities: HandoverCapabilities,
    warmup_deadline: Option<Instant>,
    cutover_deadline: Option<Instant>,
    drain_deadline: Option<Instant>,
    last_error: Option<String>,
}

impl HandoverFsm {
    pub fn new(capabilities: HandoverCapabilities) -> Self {
        Self {
            state: HandoverState::Idle,
            seq: 0,
            capabilities,
            warmup_deadline: None,
            cutover_deadline: None,
            drain_deadline: None,
            last_error: None,
        }
    }

    pub fn state(&self) -> HandoverState {
        self.state
    }

    pub fn capabilities(&self) -> HandoverCapabilities {
        self.capabilities
    }

    #[cfg(test)]
    pub fn last_error(&self) -> Option<&str> {
        self.last_error.as_deref()
    }

    /// Transitions `Idle | RolledBack -> Warming` with a monotonic warm-up deadline.
    pub fn begin_warming(&mut self, now: Instant, warmup_timeout: Duration) -> Result<u64, String> {
        match self.state {
            HandoverState::Idle | HandoverState::RolledBack => {
                self.seq += 1;
                self.state = HandoverState::Warming;
                self.warmup_deadline = Some(now + warmup_timeout);
                self.cutover_deadline = None;
                self.drain_deadline = None;
                self.last_error = None;
                Ok(self.seq)
            }
            other => Err(format!(
                "cannot start warm handover while in state {}",
                other.as_str()
            )),
        }
    }

    /// Transitions `Warming -> Ready` if the monotonic warm-up deadline has not expired.
    pub fn mark_ready(&mut self, now: Instant, cutover_timeout: Duration) -> Result<(), String> {
        if self.state != HandoverState::Warming {
            return Err(format!(
                "invalid handover transition {} -> ready",
                self.state.as_str()
            ));
        }
        if let Some(deadline) = self.warmup_deadline
            && now > deadline
        {
            let msg = "replacement exceeded warm-up deadline".to_owned();
            let _ = self.rollback(msg.clone());
            return Err(msg);
        }
        self.state = HandoverState::Ready;
        self.cutover_deadline = Some(now + cutover_timeout);
        Ok(())
    }

    /// Transitions `Ready -> HandedOver` if the monotonic cutover deadline has not expired.
    pub fn commit_handover(&mut self, now: Instant, drain_timeout: Duration) -> Result<(), String> {
        if self.state != HandoverState::Ready {
            return Err(format!(
                "invalid handover transition {} -> handed_over",
                self.state.as_str()
            ));
        }
        if let Some(deadline) = self.cutover_deadline
            && now > deadline
        {
            let msg = "replacement exceeded cutover deadline".to_owned();
            let _ = self.rollback(msg.clone());
            return Err(msg);
        }
        self.state = HandoverState::HandedOver;
        self.drain_deadline = Some(now + drain_timeout);
        Ok(())
    }

    /// Transitions `HandedOver -> Draining` once the replacement owns client traffic.
    pub fn begin_draining(&mut self) -> Result<(), String> {
        if self.state != HandoverState::HandedOver {
            return Err(format!(
                "invalid handover transition {} -> draining",
                self.state.as_str()
            ));
        }
        self.state = HandoverState::Draining;
        Ok(())
    }

    /// Transitions `Warming | Ready -> RolledBack`; disallowed after commit.
    pub fn rollback(&mut self, reason: impl Into<String>) -> Result<(), String> {
        match self.state {
            HandoverState::Warming | HandoverState::Ready => {
                self.state = HandoverState::RolledBack;
                self.warmup_deadline = None;
                self.cutover_deadline = None;
                self.last_error = Some(reason.into());
                Ok(())
            }
            other => Err(format!(
                "cannot roll back handover from state {}",
                other.as_str()
            )),
        }
    }

    pub fn remaining_cutover(&self, now: Instant) -> Duration {
        self.cutover_deadline
            .map_or(Duration::ZERO, |d| d.saturating_duration_since(now))
    }

    pub fn remaining_drain(&self, now: Instant) -> Duration {
        self.drain_deadline
            .map_or(Duration::ZERO, |d| d.saturating_duration_since(now))
    }
}

#[derive(Clone, Debug)]
pub struct WarmStandbyArgs {
    pub endpoint: String,
    pub token: String,
}

#[derive(Clone, Debug)]
pub struct HandoverRecord {
    pub pid: u32,
    pub endpoint: String,
    pub token: String,
    pub listen: Option<String>,
}

/// Generates a 256-bit hex secret using `/dev/urandom` on Unix and OS-seeded `RandomState`.
pub fn random_token() -> String {
    let mut bytes = [0u8; 32];
    #[cfg(unix)]
    if let Ok(mut file) = fs::File::open("/dev/urandom") {
        use std::io::Read;
        if file.read_exact(&mut bytes).is_ok() {
            return hex_encode(&bytes);
        }
    }
    for chunk in bytes.chunks_exact_mut(8) {
        let mut hasher = RandomState::new().build_hasher();
        hasher.write_u32(std::process::id());
        chunk.copy_from_slice(&hasher.finish().to_le_bytes());
    }
    hex_encode(&bytes)
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn home_hash(home: &Path) -> String {
    let canonical = fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    let bytes = canonical.as_os_str().as_encoded_bytes();
    let mut h1: u64 = 0xcbf2_9ce4_8422_2325;
    let mut h2: u64 = 0x8422_2325_cbf2_9ce4;
    for &b in bytes {
        h1 ^= u64::from(b);
        h1 = h1.wrapping_mul(0x0000_0100_0000_01b3);
        h2 = h2.wrapping_mul(0x0000_0100_0000_01b3);
        h2 ^= u64::from(b);
    }
    format!("{h1:08x}{h2:08x}")[..16].to_owned()
}

pub fn constant_time_eq(a: &str, b: &str) -> bool {
    let a = a.as_bytes();
    let b = b.as_bytes();
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(unix)]
fn unix_control_dir() -> io::Result<PathBuf> {
    let uid = rustix::process::getuid().as_raw();
    let preferred = env::var_os("XDG_RUNTIME_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .map(|p| p.join("hexu"));
    let fallback = env::temp_dir().join(format!("hexu-{uid}"));
    let candidate = preferred
        .filter(|dir| {
            // sockaddr_un.sun_path max is 103 bytes on macOS.
            dir.join("xfer-0123456789abcdef-4194304-999.sock")
                .as_os_str()
                .as_encoded_bytes()
                .len()
                <= 103
        })
        .unwrap_or_else(|| {
            if fallback
                .join("xfer-0123456789abcdef-4194304-999.sock")
                .as_os_str()
                .as_encoded_bytes()
                .len()
                <= 103
            {
                fallback
            } else {
                PathBuf::from(format!("/tmp/hexu-{uid}"))
            }
        });
    fs::create_dir_all(&candidate)?;
    fs::set_permissions(&candidate, fs::Permissions::from_mode(0o700))?;
    Ok(candidate)
}

#[cfg(unix)]
pub fn control_socket_path(home: &Path, prefix: &str, suffix: &str) -> io::Result<PathBuf> {
    let dir = unix_control_dir()?;
    Ok(dir.join(format!("{prefix}-{}-{suffix}.sock", home_hash(home))))
}

pub fn record_path(home: &Path) -> PathBuf {
    home.join(RECORD_FILE)
}

pub fn write_record(home: &Path, record: &HandoverRecord) -> io::Result<()> {
    fs::create_dir_all(home)?;
    let path = record_path(home);
    let caps = HandoverCapabilities::detect();
    let body = serde_json::to_vec(&json!({
        "protocol": PROTOCOL_VERSION,
        "pid": record.pid,
        "endpoint": record.endpoint,
        "token": record.token,
        "listen": record.listen,
        "capabilities": caps.to_json(),
    }))
    .map_err(io::Error::other)?;
    let tmp = home.join(format!(".handover.{}.tmp", std::process::id()));
    fs::write(&tmp, body)?;
    #[cfg(unix)]
    fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))?;
    fs::rename(&tmp, &path)?;
    Ok(())
}

pub fn read_record(home: &Path) -> io::Result<HandoverRecord> {
    let bytes = fs::read(record_path(home))?;
    let val: Value = serde_json::from_slice(&bytes)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    let pid = val["pid"]
        .as_u64()
        .and_then(|v| u32::try_from(v).ok())
        .filter(|&v| v > 0)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing handover pid"))?;
    let endpoint = val["endpoint"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing handover endpoint"))?
        .to_owned();
    let token = val["token"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing handover token"))?
        .to_owned();
    let listen = val["listen"].as_str().map(String::from);
    Ok(HandoverRecord {
        pid,
        endpoint,
        token,
        listen,
    })
}

pub fn remove_record_if_owner(home: &Path, owner_pid: u32) {
    if let Ok(record) = read_record(home)
        && record.pid == owner_pid
    {
        let _ = fs::remove_file(record_path(home));
    }
}

/// Control listener owned by a live gateway for accepting handover requests.
pub struct ControlServer {
    #[cfg(unix)]
    listener: UnixListener,
    #[cfg(not(unix))]
    listener: ControlListener,
    #[cfg(unix)]
    socket_path: PathBuf,
    token: String,
    home: PathBuf,
    pid: u32,
}

impl ControlServer {
    pub fn bind(home: &Path, public: Option<SocketAddr>) -> io::Result<Self> {
        let pid = std::process::id();
        let token = random_token();
        #[cfg(unix)]
        let (listener, socket_path, endpoint) = {
            let path = control_socket_path(home, "handover", &pid.to_string())?;
            let _ = fs::remove_file(&path);
            let listener = UnixListener::bind(&path)?;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
            let endpoint = path.to_string_lossy().into_owned();
            (listener, path, endpoint)
        };
        #[cfg(not(unix))]
        let (listener, endpoint) = {
            let std_listener = std::net::TcpListener::bind("127.0.0.1:0")?;
            std_listener.set_nonblocking(true)?;
            let addr = std_listener.local_addr()?;
            let listener = ControlListener::from_std(std_listener)?;
            (listener, addr.to_string())
        };
        let record = HandoverRecord {
            pid,
            endpoint: endpoint.clone(),
            token: token.clone(),
            listen: public.map(|a| a.to_string()),
        };
        write_record(home, &record)?;
        Ok(Self {
            listener,
            #[cfg(unix)]
            socket_path,
            token,
            home: home.to_path_buf(),
            pid,
        })
    }

    pub fn token(&self) -> &str {
        &self.token
    }

    #[cfg(unix)]
    pub async fn accept(&self) -> io::Result<UnixStream> {
        let (stream, _) = self.listener.accept().await?;
        Ok(stream)
    }

    #[cfg(not(unix))]
    pub async fn accept(&self) -> io::Result<ControlStream> {
        let (stream, _) = self.listener.accept().await?;
        Ok(stream)
    }
}

impl Drop for ControlServer {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            let _ = fs::remove_file(&self.socket_path);
        }
        remove_record_if_owner(&self.home, self.pid);
    }
}

/// One-shot transfer channel between old gateway and standby new gateway.
pub struct TransferServer {
    #[cfg(unix)]
    listener: UnixListener,
    #[cfg(unix)]
    socket_path: PathBuf,
    #[cfg(not(unix))]
    listener: ControlListener,
    endpoint: String,
    token: String,
}

impl TransferServer {
    pub fn bind(home: &Path, seq: u64) -> io::Result<Self> {
        let token = random_token();
        #[cfg(unix)]
        let (listener, socket_path, endpoint) = {
            let suffix = format!("{}-{seq}", std::process::id());
            let path = control_socket_path(home, "xfer", &suffix)?;
            let _ = fs::remove_file(&path);
            let listener = UnixListener::bind(&path)?;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
            let endpoint = path.to_string_lossy().into_owned();
            (listener, path, endpoint)
        };
        #[cfg(not(unix))]
        let (listener, endpoint) = {
            let std_listener = std::net::TcpListener::bind("127.0.0.1:0")?;
            std_listener.set_nonblocking(true)?;
            let addr = std_listener.local_addr()?;
            let listener = ControlListener::from_std(std_listener)?;
            (listener, addr.to_string())
        };
        Ok(Self {
            listener,
            #[cfg(unix)]
            socket_path,
            endpoint,
            token,
        })
    }

    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }

    pub fn token(&self) -> &str {
        &self.token
    }

    #[cfg(unix)]
    pub async fn accept(&self) -> io::Result<UnixStream> {
        let (stream, _) = self.listener.accept().await?;
        Ok(stream)
    }

    #[cfg(not(unix))]
    pub async fn accept(&self) -> io::Result<ControlStream> {
        let (stream, _) = self.listener.accept().await?;
        Ok(stream)
    }
}

impl Drop for TransferServer {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            let _ = fs::remove_file(&self.socket_path);
        }
    }
}

/// Sends a JSON line and an optional listener file descriptor via `SCM_RIGHTS`.
#[cfg(unix)]
pub async fn send_commit_with_fd(
    stream: &UnixStream,
    payload: &Value,
    listener_fd: Option<BorrowedFd<'_>>,
) -> io::Result<()> {
    use rustix::net::{SendAncillaryBuffer, SendAncillaryMessage, SendFlags, sendmsg};
    use std::io::IoSlice;
    use std::mem::MaybeUninit;

    let mut data = serde_json::to_vec(payload).map_err(io::Error::other)?;
    data.push(b'\n');

    let mut sent_fd = listener_fd.is_none();
    let mut offset = 0;
    while offset < data.len() {
        stream.writable().await?;
        let n = match stream.try_io(tokio::io::Interest::WRITABLE, || {
            let slice = [IoSlice::new(&data[offset..])];
            if !sent_fd && let Some(fd) = listener_fd {
                let mut space = [MaybeUninit::uninit(); rustix::cmsg_space!(ScmRights(1))];
                let mut ancillary = SendAncillaryBuffer::new(&mut space);
                let fds = [fd];
                if !ancillary.push(SendAncillaryMessage::ScmRights(&fds)) {
                    return Err(io::Error::other("SCM_RIGHTS ancillary buffer full"));
                }
                sendmsg(stream.as_fd(), &slice, &mut ancillary, SendFlags::empty())
                    .map_err(io::Error::from)
            } else {
                let mut ancillary = SendAncillaryBuffer::default();
                sendmsg(stream.as_fd(), &slice, &mut ancillary, SendFlags::empty())
                    .map_err(io::Error::from)
            }
        }) {
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::WriteZero,
                    "handover transfer peer closed before commit",
                ));
            }
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => continue,
            Err(e) => return Err(e),
        };
        sent_fd = true;
        offset += n;
    }
    Ok(())
}

/// Receives a JSON line and an optional listener file descriptor via `SCM_RIGHTS`.
#[cfg(unix)]
pub async fn recv_commit_with_fd(
    stream: &UnixStream,
) -> io::Result<(Value, Option<tokio::net::TcpListener>)> {
    use rustix::io::{FdFlags, fcntl_setfd};
    use rustix::net::{RecvAncillaryBuffer, RecvAncillaryMessage, RecvFlags, recvmsg};
    use std::io::IoSliceMut;
    use std::mem::MaybeUninit;

    let mut received = Vec::with_capacity(256);
    let mut received_fd: Option<OwnedFd> = None;
    let mut chunk = [0u8; 4096];

    loop {
        if let Some(pos) = received.iter().position(|&b| b == b'\n') {
            let line = &received[..pos];
            let val: Value = serde_json::from_slice(line)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
            let listener = match received_fd {
                Some(fd) => {
                    let _ = fcntl_setfd(&fd, FdFlags::CLOEXEC);
                    let raw = fd.as_raw_fd();
                    let std_listener = unsafe { std::net::TcpListener::from_raw_fd(raw) };
                    std::mem::forget(fd);
                    std_listener.set_nonblocking(true)?;
                    Some(tokio::net::TcpListener::from_std(std_listener)?)
                }
                None => None,
            };
            return Ok((val, listener));
        }

        stream.readable().await?;
        let n = match stream.try_io(tokio::io::Interest::READABLE, || {
            let mut space = [MaybeUninit::uninit(); rustix::cmsg_space!(ScmRights(4))];
            let mut ancillary = RecvAncillaryBuffer::new(&mut space);
            let mut iov = [IoSliceMut::new(&mut chunk)];
            let msg = recvmsg(stream.as_fd(), &mut iov, &mut ancillary, RecvFlags::empty())
                .map_err(io::Error::from)?;
            for cmsg in ancillary.drain() {
                if let RecvAncillaryMessage::ScmRights(fds) = cmsg {
                    for fd in fds {
                        if received_fd.is_none() {
                            received_fd = Some(fd);
                        }
                    }
                }
            }
            Ok(msg.bytes)
        }) {
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "handover peer closed before commit",
                ));
            }
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => continue,
            Err(e) => return Err(e),
        };
        received.extend_from_slice(&chunk[..n]);
        if received.len() > 64 * 1024 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "handover commit frame too large",
            ));
        }
    }
}

pub async fn send_json_line<W: AsyncWriteExt + Unpin>(writer: &mut W, value: &Value) -> io::Result<()> {
    let mut data = serde_json::to_vec(value).map_err(io::Error::other)?;
    data.push(b'\n');
    writer.write_all(&data).await?;
    writer.flush().await
}

pub async fn read_json_line<R: tokio::io::AsyncRead + Unpin>(reader: &mut R) -> io::Result<Value> {
    let mut buf_reader = BufReader::new(reader);
    let mut line = String::new();
    let n = buf_reader.read_line(&mut line).await?;
    if n == 0 {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "handover control peer closed",
        ));
    }
    serde_json::from_str(line.trim()).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

/// CLI entrypoint for `hexu-server daemon handover`.
pub fn run_cli(options: &[OsString]) -> io::Result<i32> {
    let mut home = env::var_os("PASEO_HOME").filter(|v| !v.to_string_lossy().trim().is_empty());
    let mut binary: Option<PathBuf> = None;
    let mut timeout_secs: u64 = 120;
    let mut json_mode = false;
    let mut iter = options.iter();
    while let Some(arg) = iter.next() {
        let raw = arg.to_string_lossy();
        let (key, inline) = raw
            .split_once('=')
            .map_or((&*raw, None), |(k, v)| (k, Some(v)));
        match key {
            "-h" | "--help" => {
                println!(
                    "Usage: hexu-server daemon handover [options]\n\nPerform a zero-downtime warm handover to a fresh hexu-server.\n\nOptions:\n  --home <path>       Daemon home (PASEO_HOME or ~/.paseo)\n  --binary <path>     Replacement hexu-server executable (defaults to current)\n  --timeout <secs>    Warm-up deadline in seconds (default: 120)\n  --json              Emit structured JSON output\n  -h, --help          Show this help"
                );
                return Ok(0);
            }
            "--json" => json_mode = true,
            "--home" => {
                let value = inline
                    .map(OsString::from)
                    .or_else(|| iter.next().cloned())
                    .filter(|v| !v.is_empty())
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --home value"))?;
                home = Some(value);
            }
            "--binary" => {
                let value = inline
                    .map(OsString::from)
                    .or_else(|| iter.next().cloned())
                    .filter(|v| !v.is_empty())
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --binary value"))?;
                binary = Some(PathBuf::from(value));
            }
            "--timeout" => {
                let value = inline
                    .map(OsString::from)
                    .or_else(|| iter.next().cloned())
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --timeout value"))?;
                timeout_secs = value
                    .to_string_lossy()
                    .parse::<u64>()
                    .ok()
                    .filter(|&n| n > 0)
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid --timeout"))?;
            }
            other => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!("unknown option: {other}"),
                ));
            }
        }
    }
    let mut home_path = PathBuf::from(home.unwrap_or_else(|| "~/.paseo".into()));
    if let Ok(rel) = home_path.strip_prefix("~") {
        home_path = env::home_dir()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "set --home or PASEO_HOME"))?
            .join(rel);
    }
    let home_path = std::path::absolute(home_path)?;
    let record = read_record(&home_path).map_err(|e| {
        io::Error::new(
            e.kind(),
            format!(
                "no live warm-handover endpoint for {}: {e}",
                home_path.display()
            ),
        )
    })?;

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let response = rt.block_on(request_handover(
        &record,
        binary.as_deref(),
        Duration::from_secs(timeout_secs),
    ))?;

    let ok = response["ok"].as_bool().unwrap_or(false);
    if json_mode {
        println!("{response}");
    } else if ok {
        println!(
            "Handed over PID {} -> {} (warm-up {}ms, cutover {}ms)",
            response["previousPid"],
            response["newPid"],
            response["warmUpMs"],
            response["cutoverMs"]
        );
    } else {
        let err = response["error"].as_str().unwrap_or("handover failed");
        eprintln!("hexu-server: handover failed: {err}");
    }
    Ok(if ok { 0 } else { 1 })
}

async fn request_handover(
    record: &HandoverRecord,
    binary: Option<&Path>,
    wait: Duration,
) -> io::Result<Value> {
    let request = json!({
        "op": "handover",
        "token": record.token,
        "binary": binary.map(|p| p.to_string_lossy().into_owned()),
        "timeoutMs": wait.as_millis() as u64,
    });
    let total_wait = wait + Duration::from_secs(30);
    #[cfg(unix)]
    {
        let mut stream = UnixStream::connect(&record.endpoint).await?;
        send_json_line(&mut stream, &request).await?;
        timeout(total_wait, read_json_line(&mut stream))
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "handover timed out"))?
    }
    #[cfg(not(unix))]
    {
        let mut stream = ControlStream::connect(&record.endpoint).await?;
        send_json_line(&mut stream, &request).await?;
        timeout(total_wait, read_json_line(&mut stream))
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "handover timed out"))?
    }
}

#[cfg(test)]
mod fsm_tests {
    use super::*;

    #[test]
    fn fsm_enforces_deterministic_lifecycle_and_monotonic_deadlines() {
        let caps = HandoverCapabilities {
            scm_rights: true,
            single_shot_ready: true,
        };
        let mut fsm = HandoverFsm::new(caps);
        assert_eq!(fsm.state(), HandoverState::Idle);

        // Illegal transitions from Idle are rejected.
        assert!(fsm.mark_ready(Instant::now(), Duration::from_secs(5)).is_err());
        assert!(fsm.commit_handover(Instant::now(), Duration::from_secs(1)).is_err());
        assert!(fsm.begin_draining().is_err());
        assert!(fsm.rollback("nope").is_err());

        let t0 = Instant::now();
        assert_eq!(fsm.begin_warming(t0, Duration::from_secs(30)).unwrap(), 1);
        assert_eq!(fsm.state(), HandoverState::Warming);
        // Concurrent handover rejected while Warming.
        assert!(fsm.begin_warming(t0, Duration::from_secs(30)).is_err());

        // Warm-up deadline exceeded triggers clean rollback.
        let expired = t0 + Duration::from_secs(31);
        assert!(fsm.mark_ready(expired, Duration::from_secs(15)).is_err());
        assert_eq!(fsm.state(), HandoverState::RolledBack);
        assert!(fsm.last_error().is_some());

        // Can re-enter Warming cleanly after RolledBack.
        let t1 = Instant::now();
        assert_eq!(fsm.begin_warming(t1, Duration::from_secs(30)).unwrap(), 2);
        fsm.mark_ready(t1 + Duration::from_secs(2), Duration::from_secs(15))
            .unwrap();
        assert_eq!(fsm.state(), HandoverState::Ready);

        // Mid-cutover rollback allowed before commit, then another full happy path.
        fsm.rollback("ack failed").unwrap();
        assert_eq!(fsm.state(), HandoverState::RolledBack);

        let t2 = Instant::now();
        assert_eq!(fsm.begin_warming(t2, Duration::from_secs(30)).unwrap(), 3);
        fsm.mark_ready(t2 + Duration::from_millis(50), Duration::from_secs(15))
            .unwrap();
        fsm.commit_handover(t2 + Duration::from_millis(80), Duration::from_secs(1))
            .unwrap();
        assert_eq!(fsm.state(), HandoverState::HandedOver);
        // Rollback after commit is forbidden.
        assert!(fsm.rollback("too late").is_err());
        fsm.begin_draining().unwrap();
        assert_eq!(fsm.state(), HandoverState::Draining);
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use tokio::net::{TcpListener, TcpStream};

    #[tokio::test]
    async fn scm_rights_passes_live_tcp_listener_without_dropping_queued_clients() {
        let dir = tempfile::tempdir().unwrap();
        let xfer = TransferServer::bind(dir.path(), 1).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        // Client connects BEFORE fd handover completes; kernel backlog holds the connection.
        let mut client = TcpStream::connect(addr).await.unwrap();

        let endpoint = xfer.endpoint().to_owned();
        let receiver = tokio::spawn(async move {
            let stream = UnixStream::connect(endpoint).await.unwrap();
            let (msg, fd_listener) = recv_commit_with_fd(&stream).await.unwrap();
            assert_eq!(msg["step"], "commit");
            let fd_listener = fd_listener.unwrap();
            let (mut accepted, _) = fd_listener.accept().await.unwrap();
            accepted.write_all(b"new-server").await.unwrap();
        });

        let server_stream = xfer.accept().await.unwrap();
        send_commit_with_fd(
            &server_stream,
            &json!({"step": "commit", "listen": addr.to_string()}),
            Some(listener.as_fd()),
        )
        .await
        .unwrap();
        drop(listener);
        receiver.await.unwrap();

        let mut buf = [0u8; 10];
        tokio::io::AsyncReadExt::read_exact(&mut client, &mut buf)
            .await
            .unwrap();
        assert_eq!(&buf, b"new-server");
    }
}
