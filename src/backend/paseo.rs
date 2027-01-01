use super::Backend;
use crate::daemon_log::Watcher;
#[cfg(unix)]
use rustix::process::{Pid, Signal, kill_process};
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

pub struct Launch {
    supervisor: PathBuf,
    home: PathBuf,
    listen: Option<String>,
    args: Vec<OsString>,
}

impl Launch {
    pub fn parse(exe: PathBuf, options: &[OsString]) -> io::Result<Self> {
        let mut home = env::var_os("PASEO_HOME").filter(|v| !v.to_string_lossy().trim().is_empty());
        let mut listen = env::var("PASEO_LISTEN").ok();
        let mut args = Vec::new();
        let mut iter = options.iter();
        while let Some(arg) = iter.next() {
            let raw = arg.to_string_lossy();
            let (key, value) = raw
                .split_once('=')
                .map_or((&*raw, None), |(k, v)| (k, Some(v)));
            if !matches!(key, "--home" | "--listen" | "--port") {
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
                _ => {
                    listen = Some(
                        value
                            .into_string()
                            .map_err(|_| invalid("invalid --listen"))?,
                    )
                }
            }
        }
        let mut home = PathBuf::from(home.unwrap_or_else(|| "~/.paseo".into()));
        if let Ok(path) = home.strip_prefix("~") {
            home = env::home_dir()
                .ok_or_else(|| invalid("set --home or PASEO_HOME"))?
                .join(path);
        }
        Ok(Self {
            supervisor: crate::sibling(&exe, "hexu-paseo-daemon"),
            home: std::path::absolute(home)?,
            listen,
            args,
        })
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

const PARQUET_WRITER: &str = "HEXU_PARQUET_WRITER";

/// The program of the Parquet plugin that this release ships, unless the user has set another.
fn parquet_writer(supervisor: &Path) -> Option<PathBuf> {
    if [PARQUET_WRITER, "PASEO_PARQUET_WRITER"]
        .iter()
        .any(|name| env::var_os(name).is_some())
    {
        return None;
    }
    let writer = supervisor.with_file_name(format!("hexu-parquet{}", env::consts::EXE_SUFFIX));
    writer.is_file().then_some(writer)
}

pub struct PaseoBackend {
    child: Child,
    pid: Option<u32>,
    runtime: TempDir,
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

impl Backend for PaseoBackend {
    type Config = Launch;

    fn spawn(config: Launch, public: Option<SocketAddr>) -> io::Result<Self> {
        let runtime = tempfile::Builder::new().prefix("hexu-").tempdir()?;
        let log = Watcher::start(&config.home)
            .inspect_err(|e| eprintln!("hexu-server: backend crashes are not recorded: {e}"))
            .ok();
        let mut cmd = Command::new(&config.supervisor);
        if let Some(writer) = parquet_writer(&config.supervisor) {
            cmd.env(PARQUET_WRITER, writer);
        }
        cmd.args(config.args)
            .env("PASEO_HOME", config.home)
            .env_remove("PASEO_HOST")
            .env_remove("PASEO_DESKTOP_MANAGED")
            .env("HEXU_GATEWAY_PID", std::process::id().to_string())
            .env_remove("HEXU_GATEWAY_LISTEN")
            .env_remove("HEXU_GATEWAY_PORT_FILE")
            .kill_on_drop(true);
        if let Some(listen) = config.listen {
            cmd.env("PASEO_LISTEN", listen);
        }
        if let Some(addr) = public {
            cmd.env("HEXU_GATEWAY_LISTEN", addr.to_string())
                .env("HEXU_GATEWAY_PORT_FILE", runtime.path().join("port"));
        }
        #[cfg(unix)]
        cmd.process_group(0);
        let child = cmd.spawn()?;
        Ok(Self {
            pid: child.id(),
            child,
            runtime,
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
    fn finds_the_parquet_writer_of_the_release() {
        let dir = tempfile::tempdir().unwrap();
        let supervisor = dir.path().join("hexu-paseo-daemon");
        assert_eq!(parquet_writer(&supervisor), None);
        let writer = dir
            .path()
            .join(format!("hexu-parquet{}", env::consts::EXE_SUFFIX));
        fs::write(&writer, "").unwrap();
        assert_eq!(parquet_writer(&supervisor), Some(writer));
    }
}
