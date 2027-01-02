use super::{Backend, WarmStatus};
use crate::{daemon_log::Watcher, handover};
#[cfg(unix)]
use rustix::process::{Pid, Signal, kill_process};
use serde_json::Value;
use std::{
    env,
    ffi::OsString,
    fs, io,
    net::SocketAddr,
    path::{Path, PathBuf},
    process::ExitStatus,
    time::Duration,
};
use tempfile::TempDir;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    process::{Child, Command},
    time::timeout,
};

#[derive(Clone)]
pub struct Launch {
    pub exe: PathBuf,
    supervisor: PathBuf,
    pub home: PathBuf,
    pub listen: Option<String>,
    pub args: Vec<OsString>,
    pub warm_standby: Option<handover::WarmStandbyArgs>,
    pub warm_ready_endpoint: Option<String>,
}

impl Launch {
    pub fn parse(exe: PathBuf, options: &[OsString]) -> io::Result<Self> {
        let mut home = env::var_os("PASEO_HOME").filter(|v| !v.to_string_lossy().trim().is_empty());
        let mut listen = env::var("PASEO_LISTEN").ok();
        let mut args = Vec::new();
        let mut warm_endpoint: Option<String> = None;
        let mut warm_token: Option<String> = None;
        let mut iter = options.iter();
        while let Some(arg) = iter.next() {
            let raw = arg.to_string_lossy();
            let (key, value) = raw
                .split_once('=')
                .map_or((&*raw, None), |(k, v)| (k, Some(v)));
            if !matches!(
                key,
                "--home" | "--listen" | "--port" | "--warm-handover" | "--warm-token"
            ) {
                args.push(arg.clone());
                continue;
            }
            let value = value
                .map(OsString::from)
                .or_else(|| iter.next().cloned())
                .filter(|v| !v.is_empty())
                .ok_or_else(|| invalid(format!("missing {key} value")))?;
            match key {
                "--home" => home = Some(value),
                "--port" => {
                    let port = value
                        .to_string_lossy()
                        .parse::<u16>()
                        .map_err(|_| invalid("invalid --port"))?;
                    listen = Some(format!("127.0.0.1:{port}"));
                }
                "--listen" => {
                    listen = Some(
                        value
                            .into_string()
                            .map_err(|_| invalid("invalid --listen"))?,
                    )
                }
                "--warm-handover" => {
                    warm_endpoint = Some(
                        value
                            .into_string()
                            .map_err(|_| invalid("invalid --warm-handover"))?,
                    )
                }
                "--warm-token" => {
                    warm_token = Some(
                        value
                            .into_string()
                            .map_err(|_| invalid("invalid --warm-token"))?,
                    )
                }
                _ => unreachable!(),
            }
        }
        let warm_standby = match (warm_endpoint, warm_token) {
            (Some(endpoint), Some(token)) => Some(handover::WarmStandbyArgs { endpoint, token }),
            (None, None) => None,
            _ => {
                return Err(invalid(
                    "--warm-handover and --warm-token must be provided together",
                ));
            }
        };
        let mut home = PathBuf::from(home.unwrap_or_else(|| "~/.paseo".into()));
        if let Ok(path) = home.strip_prefix("~") {
            home = env::home_dir()
                .ok_or_else(|| invalid("set --home or PASEO_HOME"))?
                .join(path);
        }
        Ok(Self {
            supervisor: crate::sibling(&exe, "hexu-paseo-daemon"),
            exe,
            home: std::path::absolute(home)?,
            listen,
            args,
            warm_standby,
            warm_ready_endpoint: None,
        })
    }

    pub fn replacement_args(
        &self,
        xfer_endpoint: &str,
        xfer_token: &str,
        public: Option<SocketAddr>,
    ) -> Vec<OsString> {
        let mut out = vec![
            OsString::from("daemon"),
            OsString::from("run"),
            OsString::from("--home"),
            self.home.as_os_str().to_owned(),
            OsString::from("--warm-handover"),
            OsString::from(xfer_endpoint),
            OsString::from("--warm-token"),
            OsString::from(xfer_token),
        ];
        if let Some(addr) = public {
            out.push(OsString::from("--listen"));
            out.push(OsString::from(addr.to_string()));
        } else if let Some(listen) = &self.listen {
            out.push(OsString::from("--listen"));
            out.push(OsString::from(listen));
        }
        out.extend(self.args.iter().cloned());
        out
    }

    pub fn listen(&self) -> io::Result<Option<SocketAddr>> {
        if let Some(listen) = &self.listen {
            return local_target(listen);
        }
        let config = match fs::read(self.home.join("config.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => serde_json::Value::Null,
            Err(e) => return Err(e),
        };
        if let Some(listen) = config["daemon"]["listen"].as_str() {
            return local_target(listen);
        }
        local_target(&env::var("PORT").unwrap_or_else(|_| "6767".into()))
    }
}

fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message.into())
}

// Never turn a remote peer into a trusted loopback client. Leave external,
// Unix and named-pipe listeners (and any additional listeners) with Paseo.
fn local_target(listen: &str) -> io::Result<Option<SocketAddr>> {
    let main = listen.split(',').next().unwrap_or_default().trim();
    let (host, port) = main.rsplit_once(':').unwrap_or(("", main));
    let ip = match host {
        "" | "localhost" | "127.0.0.1" => [127, 0, 0, 1].into(),
        "::1" | "[::1]" => std::net::IpAddr::V6(std::net::Ipv6Addr::LOCALHOST),
        _ => return Ok(None),
    };
    if main.starts_with(['/', '~', '\\']) {
        return Ok(None);
    }
    Ok(Some(SocketAddr::new(
        ip,
        port.parse().map_err(|_| invalid("invalid listen port"))?,
    )))
}

/// Programs of bundled plugins that a release ships beside the supervisor, with the variables that
/// name them. The gateway sets the first variable.
const HELPERS: [(&str, &[&str]); 2] = [
    (
        "hexu-parquet",
        &["HEXU_PARQUET_WRITER", "PASEO_PARQUET_WRITER"],
    ),
    ("hexu-agent-freeze", &["HEXU_FREEZE_HELPER"]),
];

/// The shipped program, unless one of the values names a program of the user's choice.
fn shipped_helper(
    supervisor: &Path,
    program: &str,
    values: impl IntoIterator<Item = OsString>,
) -> Option<PathBuf> {
    let daemon = supervisor.file_name()?;
    // A server started from an agent's shell inherits the path that an older release set.
    let of_a_release = |path: &Path| {
        path.is_absolute() && (!path.exists() || path.with_file_name(daemon).is_file())
    };
    if values
        .into_iter()
        .any(|value| !value.is_empty() && !of_a_release(Path::new(&value)))
    {
        return None;
    }
    let helper = supervisor.with_file_name(format!("{program}{}", env::consts::EXE_SUFFIX));
    helper.is_file().then_some(helper)
}

async fn internal_http_request(
    endpoint: SocketAddr,
    method: &str,
    path: &str,
    token: &str,
    extra_headers: &[(&str, &str)],
) -> io::Result<(u16, Vec<u8>)> {
    let mut socket = TcpStream::connect(endpoint).await?;
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: localhost\r\nX-Hexu-Handover-Token: {token}\r\n"
    );
    for (name, value) in extra_headers {
        req.push_str(name);
        req.push_str(": ");
        req.push_str(value);
        req.push_str("\r\n");
    }
    req.push_str("Content-Length: 0\r\nConnection: close\r\n\r\n");
    socket.write_all(req.as_bytes()).await?;
    let mut raw = Vec::with_capacity(512);
    socket.read_to_end(&mut raw).await?;
    let header_end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "malformed HTTP response"))?;
    let status_line = std::str::from_utf8(&raw[..header_end])
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid UTF-8 status"))?
        .lines()
        .next()
        .unwrap_or("");
    let code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing HTTP status code"))?;
    let body = raw[header_end + 4..].to_vec();
    Ok((code, body))
}

pub struct PaseoBackend {
    child: Child,
    pid: Option<u32>,
    home: PathBuf,
    runtime: TempDir,
    has_port_file: bool,
    handover_token: String,
    log: Option<Watcher>,
}

#[cfg(unix)]
impl PaseoBackend {
    fn signal(&self, signal: Signal) -> io::Result<()> {
        if let Some(pid) = self.child.id().and_then(|id| Pid::from_raw(id as i32)) {
            match kill_process(pid, signal) {
                Ok(()) | Err(rustix::io::Errno::SRCH) => (),
                Err(e) => return Err(e.into()),
            }
        }
        Ok(())
    }
}

fn require_handover_ack(
    code: u16,
    body: &[u8],
    positive_field: &str,
    epoch: u64,
    candidate_id: &str,
    predecessor_cas: u64,
) -> io::Result<()> {
    if code == 404 {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "backend lacks warm handover support; a cold restart is required",
        ));
    }
    if code != 200 {
        return Err(io::Error::other(format!(
            "{positive_field} acknowledgement failed (HTTP {code}): {}",
            String::from_utf8_lossy(body).trim()
        )));
    }
    let ack: Value = serde_json::from_slice(body)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    if ack[positive_field].as_bool() != Some(true)
        || ack["handoverEpoch"].as_u64() != Some(epoch)
        || ack["candidateId"].as_str() != Some(candidate_id)
        || ack["predecessorCasVersion"].as_u64() != Some(predecessor_cas)
        || (positive_field == "activated"
            && ack["casVersion"].as_u64() != predecessor_cas.checked_add(1))
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid {positive_field} acknowledgement"),
        ));
    }
    Ok(())
}

impl Backend for PaseoBackend {
    type Config = Launch;

    fn spawn(config: Launch, public: Option<SocketAddr>, warm_standby: bool) -> io::Result<Self> {
        let runtime = tempfile::Builder::new().prefix("hexu-").tempdir()?;
        let handover_token = handover::random_token();
        let log = Watcher::start(&config.home)
            .inspect_err(|e| eprintln!("hexu-server: backend crashes are not recorded: {e}"))
            .ok();
        let mut cmd = Command::new(&config.supervisor);
        for (program, names) in HELPERS {
            let values = names.iter().filter_map(env::var_os);
            if let Some(helper) = shipped_helper(&config.supervisor, program, values) {
                for name in names {
                    cmd.env_remove(name);
                }
                cmd.env(names[0], helper);
            }
        }
        cmd.args(config.args)
            .env("PASEO_HOME", &config.home)
            .env_remove("PASEO_HOST")
            .env_remove("PASEO_DESKTOP_MANAGED")
            .env("HEXU_GATEWAY_PID", std::process::id().to_string())
            .env(
                "HEXU_SERVER_RELEASE_TAG",
                crate::RELEASE_TAG.unwrap_or_default(),
            )
            .env("HEXU_HANDOVER_TOKEN", &handover_token)
            .env_remove("HEXU_WARM_STANDBY")
            .env_remove("HEXU_WARM_READY_ENDPOINT")
            .env_remove("HEXU_GATEWAY_LISTEN")
            .env_remove("HEXU_GATEWAY_PORT_FILE")
            .kill_on_drop(true);
        if warm_standby {
            cmd.env("HEXU_WARM_STANDBY", "1");
            if let Some(ref ready_ep) = config.warm_ready_endpoint {
                cmd.env("HEXU_WARM_READY_ENDPOINT", ready_ep);
            }
        }
        if let Some(listen) = config.listen {
            cmd.env("PASEO_LISTEN", listen);
        }
        if let Some(addr) = public {
            cmd.env("HEXU_GATEWAY_LISTEN", addr.to_string())
                .env("HEXU_GATEWAY_PORT_FILE", runtime.path().join("port"));
        }
        #[cfg(unix)]
        cmd.process_group(0);
        #[cfg(windows)]
        cmd.creation_flags(crate::WINDOWS_DETACHED_BACKGROUND_FLAGS);
        let child = cmd.spawn()?;
        Ok(Self {
            pid: child.id(),
            child,
            home: config.home,
            runtime,
            has_port_file: public.is_some(),
            handover_token,
            log,
        })
    }

    fn endpoint(&self) -> io::Result<SocketAddr> {
        // Reread only on connect. A hot replacement binds a fresh ephemeral port.
        let port = fs::read_to_string(self.runtime.path().join("port"))?;
        let port = port
            .trim()
            .parse::<u16>()
            .map_err(|_| invalid("invalid worker port"))?;
        Ok(([127, 0, 0, 1], port).into())
    }

    async fn health_check(endpoint: SocketAddr) -> io::Result<()> {
        let mut socket = TcpStream::connect(endpoint).await?;
        socket
            .write_all(b"GET /api/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            .await?;
        let mut status = [0; 12];
        socket.read_exact(&mut status).await?;
        if status != *b"HTTP/1.1 200" && status != *b"HTTP/1.0 200" {
            return Err(io::Error::other("worker health check failed"));
        }
        Ok(())
    }

    fn handover_token(&self) -> &str {
        &self.handover_token
    }

    async fn warm_status(endpoint: SocketAddr, token: &str) -> io::Result<WarmStatus> {
        let (code, body) =
            internal_http_request(endpoint, "GET", "/api/internal/warm-status", token, &[]).await?;
        if code == 404 {
            return Ok(WarmStatus {
                ready: false,
                fatal: true,
                error: Some(
                    "backend lacks warm handover support; a cold restart is required".into(),
                ),
                plugins_ready: false,
            });
        }
        let val: Value = serde_json::from_slice(&body)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        let ready = val["ready"].as_bool().unwrap_or(false);
        let fatal = code == 503 || val["fatal"].as_bool().unwrap_or(false);
        let error = val["error"].as_str().map(String::from);
        let plugins_ready = val["plugins"]["ready"].as_bool().unwrap_or(ready);
        Ok(WarmStatus {
            ready,
            fatal,
            error,
            plugins_ready,
        })
    }

    async fn warm_ready(
        endpoint: SocketAddr,
        token: &str,
        timeout_ms: u64,
    ) -> io::Result<WarmStatus> {
        let clamped = timeout_ms.min(600_000);
        let path = format!("/api/internal/warm-ready?timeoutMs={clamped}");
        let (code, body) = internal_http_request(endpoint, "GET", &path, token, &[]).await?;
        if code == 404 {
            return Self::warm_status(endpoint, token).await;
        }
        let val: Value = serde_json::from_slice(&body)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        let ready = val["ready"].as_bool().unwrap_or(false);
        let fatal = code == 503 || val["fatal"].as_bool().unwrap_or(false);
        let error = val["error"].as_str().map(String::from);
        let plugins_ready = val["plugins"]["ready"].as_bool().unwrap_or(ready);
        Ok(WarmStatus {
            ready,
            fatal,
            error,
            plugins_ready,
        })
    }

    async fn activate(
        &self,
        handover_epoch: u64,
        candidate_id: &str,
        predecessor_cas_version: u64,
    ) -> io::Result<()> {
        let endpoint = self.endpoint()?;
        let epoch_str = handover_epoch.to_string();
        let pred_cas_str = predecessor_cas_version.to_string();
        let (code, body) = internal_http_request(
            endpoint,
            "POST",
            "/api/internal/warm-activate",
            &self.handover_token,
            &[
                ("X-Hexu-Handover-Epoch", epoch_str.as_str()),
                ("X-Hexu-Handover-Candidate", candidate_id),
                ("X-Hexu-Handover-Predecessor-Cas", pred_cas_str.as_str()),
            ],
        )
        .await?;
        require_handover_ack(
            code,
            &body,
            "activated",
            handover_epoch,
            candidate_id,
            predecessor_cas_version,
        )
    }

    async fn quiesce(
        &self,
        handover_epoch: u64,
        candidate_id: &str,
        predecessor_cas_version: u64,
    ) -> io::Result<()> {
        let endpoint = self.endpoint()?;
        let epoch_str = handover_epoch.to_string();
        let pred_cas_str = predecessor_cas_version.to_string();
        let (code, body) = internal_http_request(
            endpoint,
            "POST",
            "/api/internal/warm-quiesce",
            &self.handover_token,
            &[
                ("X-Hexu-Handover-Epoch", epoch_str.as_str()),
                ("X-Hexu-Handover-Candidate", candidate_id),
                ("X-Hexu-Handover-Predecessor-Cas", pred_cas_str.as_str()),
            ],
        )
        .await?;
        require_handover_ack(
            code,
            &body,
            "quiesced",
            handover_epoch,
            candidate_id,
            predecessor_cas_version,
        )
    }

    fn reload(&self) -> io::Result<()> {
        #[cfg(unix)]
        self.signal(Signal::HUP)?;
        Ok(())
    }

    async fn shutdown(&mut self) -> io::Result<ExitStatus> {
        #[cfg(unix)]
        self.signal(Signal::TERM)?;
        // Windows delivers Ctrl+C to the console group. The supervisor gives
        // its worker ten seconds to persist state before forced termination.
        if let Ok(status) = timeout(Duration::from_secs(12), self.wait()).await {
            return status;
        }
        self.child.kill().await?;
        self.wait().await
    }

    async fn wait(&mut self) -> io::Result<ExitStatus> {
        self.child.wait().await
    }

    fn ended(&mut self, status: ExitStatus, was_ready: bool) {
        if let Some(log) = &self.log {
            log.supervisor_ended(status, self.pid, was_ready);
        }
    }

    fn home(&self) -> &Path {
        &self.home
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_proxy_local_tcp() {
        for addr in ["0", ":0", "localhost:0", "127.0.0.1:0", "[::1]:0"] {
            let target = local_target(addr).unwrap().unwrap();
            assert!(target.ip().is_loopback());
            assert_eq!(target.port(), 0);
        }
        for addr in [
            "0.0.0.0:0",
            "[::]:0",
            "example.org:0",
            "/socket",
            "unix:///socket",
            "pipe://test",
            r"\\.\pipe\test",
        ] {
            assert_eq!(local_target(addr).unwrap(), None);
        }
        assert!(local_target("localhost:bad").is_err());
    }

    #[test]
    fn passes_shipped_helpers_unless_the_user_chose_another() {
        let dir = tempfile::tempdir().unwrap();
        let file = |folder: &str, name: &str| {
            let path = dir
                .path()
                .join(folder)
                .join(format!("{name}{}", env::consts::EXE_SUFFIX));
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, "").unwrap();
            path
        };
        let supervisor = file("new", "hexu-paseo-daemon");
        file("old", "hexu-paseo-daemon");
        for (program, _) in HELPERS {
            let find = |values: Vec<OsString>| shipped_helper(&supervisor, program, values);
            assert_eq!(find(vec![]), None);
            let shipped = file("new", program);
            assert_eq!(find(vec![]), Some(shipped.clone()));
            assert_eq!(find(vec!["".into()]), Some(shipped.clone()));
            let old = file("old", program);
            assert_eq!(find(vec![old.into()]), Some(shipped.clone()));
            let pruned = dir.path().join("pruned").join(program);
            assert_eq!(find(vec![pruned.into()]), Some(shipped));
            assert_eq!(find(vec![file("user", program).into()]), None);
            assert_eq!(find(vec![program.into()]), None);
        }
    }
}

#[cfg(test)]
mod handover_ack_tests {
    use super::*;

    #[test]
    fn requires_positive_exact_ack() {
        let ack = serde_json::json!({
            "activated": true, "quiesced": true, "handoverEpoch": 7,
            "candidateId": "winner", "predecessorCasVersion": 3, "casVersion": 4,
        });
        for field in ["activated", "quiesced"] {
            let check = |code, body: &[u8]| require_handover_ack(code, body, field, 7, "winner", 3);
            assert!(check(200, ack.to_string().as_bytes()).is_ok());
            assert!(check(404, ack.to_string().as_bytes()).is_err());
            assert!(check(200, b"broken json").is_err());
            for key in [
                field,
                "handoverEpoch",
                "candidateId",
                "predecessorCasVersion",
            ] {
                let mut wrong = ack.clone();
                wrong[key] = Value::Null;
                assert!(check(200, wrong.to_string().as_bytes()).is_err());
            }
        }
    }
}
