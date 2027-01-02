use crate::{
    backend::{Backend, paseo::Launch},
    handover::{self, ControlServer, TransferServer, WarmStandbyArgs},
    systemd,
};
use serde_json::{Value, json};
#[cfg(unix)]
use std::os::fd::AsFd;
use std::{
    io,
    net::SocketAddr,
    path::PathBuf,
    process::{ExitStatus, Stdio},
    time::{Duration, Instant},
};
use tokio::{
    io::copy_bidirectional_with_sizes,
    net::{TcpListener, TcpSocket, TcpStream},
    process::{Child, Command},
    sync::oneshot,
    task::JoinSet,
    time::{sleep, timeout},
};

#[cfg(unix)]
type ControlPeer = tokio::net::UnixStream;
#[cfg(not(unix))]
type ControlPeer = tokio::net::TcpStream;

const BUFFER: usize = 64 * 1024;
const DEFAULT_HANDOVER_TIMEOUT_MS: u64 = 120_000;

async fn forward(mut client: TcpStream, endpoint: SocketAddr) -> io::Result<()> {
    client.set_nodelay(true)?;
    let mut upstream = TcpStream::connect(endpoint).await?;
    upstream.set_nodelay(true)?;
    copy_bidirectional_with_sizes(&mut client, &mut upstream, BUFFER, BUFFER).await?;
    Ok(())
}

fn bind(addr: SocketAddr) -> io::Result<TcpListener> {
    let socket = if addr.is_ipv4() {
        TcpSocket::new_v4()?
    } else {
        TcpSocket::new_v6()?
    };
    // Windows SO_REUSEADDR would allow another listener on a live port.
    #[cfg(unix)]
    socket.set_reuseaddr(true)?;
    socket.bind(addr)?;
    socket.listen(1024)
}

#[cfg(not(unix))]
async fn bind_with_retry(addr: SocketAddr, max_wait: Duration) -> io::Result<TcpListener> {
    let deadline = Instant::now() + max_wait;
    loop {
        match bind(addr) {
            Ok(listener) => return Ok(listener),
            Err(e) if e.kind() == io::ErrorKind::AddrInUse && Instant::now() < deadline => {
                sleep(Duration::from_millis(5)).await;
            }
            Err(e) => return Err(e),
        }
    }
}

fn exit_code(status: ExitStatus) -> i32 {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return 128 + signal;
        }
    }
    status.code().unwrap_or(1)
}

struct WarmedPeer {
    new_pid: u32,
    warm_up_ms: u64,
    plugins_ready: bool,
    xfer_stream: ControlPeer,
    caller: ControlPeer,
    standby_child: Child,
    _xfer_server: TransferServer,
}

enum HandoverPhase1 {
    Ready(WarmedPeer),
    Failed,
}

/// Phase 1 warm-up runs concurrently with live traffic: old server NEVER stops accepting!
async fn run_phase1_warmup(
    launch: Launch,
    public: Option<SocketAddr>,
    binary: PathBuf,
    timeout_ms: u64,
    seq: u64,
    mut caller: ControlPeer,
) -> HandoverPhase1 {
    let old_pid = std::process::id();
    let xfer = match TransferServer::bind(&launch.home, seq) {
        Ok(x) => x,
        Err(e) => {
            let _ = handover::send_json_line(
                &mut caller,
                &json!({
                    "ok": false,
                    "rolledBack": true,
                    "activePid": old_pid,
                    "error": format!("failed to open handover transfer channel: {e}"),
                }),
            )
            .await;
            return HandoverPhase1::Failed;
        }
    };

    let args = launch.replacement_args(xfer.endpoint(), xfer.token(), public);
    let mut cmd = Command::new(&binary);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .kill_on_drop(false);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let _ = handover::send_json_line(
                &mut caller,
                &json!({
                    "ok": false,
                    "rolledBack": true,
                    "activePid": old_pid,
                    "error": format!("failed to spawn replacement {}: {e}", binary.display()),
                }),
            )
            .await;
            return HandoverPhase1::Failed;
        }
    };

    let wait_limit = Duration::from_millis(timeout_ms.clamp(1_000, 600_000));
    let expected_token = xfer.token().to_owned();
    let start = Instant::now();

    let outcome: Result<(u32, u64, bool, ControlPeer), String> = tokio::select! {
        status = child.wait() => {
            match status {
                Ok(s) => Err(format!("replacement exited during warm-up ({s})")),
                Err(e) => Err(format!("replacement wait error during warm-up: {e}")),
            }
        }
        _ = sleep(wait_limit) => {
            Err(format!("replacement did not finish warm-up within {}ms", wait_limit.as_millis()))
        }
        accepted = async {
            loop {
                let mut stream = xfer.accept().await.map_err(|e| format!("transfer accept failed: {e}"))?;
                let msg = match timeout(Duration::from_secs(10), handover::read_json_line(&mut stream)).await {
                    Ok(Ok(m)) => m,
                    Ok(Err(e)) => return Err(format!("invalid warm-up handshake: {e}")),
                    Err(_) => return Err("timed out reading warm-up handshake".into()),
                };
                let token = msg["token"].as_str().unwrap_or("");
                if !handover::constant_time_eq(token, &expected_token) {
                    continue;
                }
                if msg["step"].as_str() != Some("ready") {
                    return Err(format!("unexpected warm-up message: {msg}"));
                }
                let new_pid = msg["pid"]
                    .as_u64()
                    .and_then(|v| u32::try_from(v).ok())
                    .filter(|&v| v > 0)
                    .ok_or_else(|| "missing replacement pid".to_owned())?;
                let warm_up_ms = msg["warmUpMs"]
                    .as_u64()
                    .unwrap_or_else(|| start.elapsed().as_millis() as u64);
                let plugins_ready = msg["pluginsReady"].as_bool().unwrap_or(true);
                return Ok((new_pid, warm_up_ms, plugins_ready, stream));
            }
        } => accepted,
    };

    match outcome {
        Ok((new_pid, warm_up_ms, plugins_ready, xfer_stream)) => HandoverPhase1::Ready(WarmedPeer {
            new_pid,
            warm_up_ms,
            plugins_ready,
            xfer_stream,
            caller,
            standby_child: child,
            _xfer_server: xfer,
        }),
        Err(reason) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let _ = handover::send_json_line(
                &mut caller,
                &json!({
                    "ok": false,
                    "rolledBack": true,
                    "activePid": old_pid,
                    "error": reason,
                }),
            )
            .await;
            HandoverPhase1::Failed
        }
    }
}

async fn connect_transfer(endpoint: &str) -> io::Result<ControlPeer> {
    #[cfg(unix)]
    {
        tokio::net::UnixStream::connect(endpoint).await
    }
    #[cfg(not(unix))]
    {
        tokio::net::TcpStream::connect(endpoint).await
    }
}

/// Boots in warm-standby mode, warms backend + plugins, receives listener fd, and activates.
async fn boot_warm_standby<B: Backend<Config = Launch>>(
    listen: Option<SocketAddr>,
    config: Launch,
    standby: WarmStandbyArgs,
) -> io::Result<(B, Option<TcpListener>, Option<SocketAddr>, Option<ControlServer>)> {
    let warm_start = Instant::now();
    let mut backend = B::spawn(config, listen, true)?;
    let deadline = sleep(Duration::from_secs(600));
    tokio::pin!(deadline);

    let handover_token = backend.handover_token().to_owned();
    let plugins_ready = loop {
        let probe = backend.endpoint().ok();
        let token = handover_token.as_str();
        tokio::select! {
            status = backend.wait() => {
                let code = status.map(exit_code).unwrap_or(1);
                return Err(io::Error::other(format!("backend exited during warm-up (code {code})")));
            }
            _ = &mut deadline => {
                let _ = backend.shutdown().await;
                return Err(io::Error::new(io::ErrorKind::TimedOut, "backend warm-up timed out"));
            }
            status = async {
                if let Some(addr) = probe
                    && let Ok(res) = timeout(Duration::from_secs(2), B::warm_status(addr, token)).await
                {
                    return Some(res);
                }
                sleep(Duration::from_millis(20)).await;
                None
            } => {
                match status {
                    Some(Ok(ws)) if ws.fatal => {
                        let _ = backend.shutdown().await;
                        return Err(io::Error::other(
                            ws.error.unwrap_or_else(|| "required plugin failed during warm-up".into()),
                        ));
                    }
                    Some(Ok(ws)) if ws.ready => break ws.plugins_ready,
                    Some(Ok(_)) | Some(Err(_)) | None => {}
                }
            }
        }
    };

    let warm_up_ms = warm_start.elapsed().as_millis() as u64;
    let mut xfer = connect_transfer(&standby.endpoint).await?;
    handover::send_json_line(
        &mut xfer,
        &json!({
            "step": "ready",
            "token": standby.token,
            "pid": std::process::id(),
            "warmUpMs": warm_up_ms,
            "pluginsReady": plugins_ready,
        }),
    )
    .await?;

    #[cfg(unix)]
    let (commit_msg, listener) = timeout(
        Duration::from_secs(30),
        handover::recv_commit_with_fd(&xfer),
    )
    .await
    .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "timed out waiting for handover commit"))??;

    #[cfg(not(unix))]
    let (commit_msg, listener) = {
        let msg = timeout(Duration::from_secs(30), handover::read_json_line(&mut xfer))
            .await
            .map_err(|_| {
                io::Error::new(io::ErrorKind::TimedOut, "timed out waiting for handover commit")
            })??;
        let bind_addr = msg["listen"]
            .as_str()
            .and_then(|s| s.parse::<SocketAddr>().ok())
            .or(listen);
        let listener = match bind_addr {
            Some(addr) => Some(bind_with_retry(addr, Duration::from_secs(5)).await?),
            None => None,
        };
        (msg, listener)
    };

    let step = commit_msg["step"].as_str().unwrap_or("");
    if step != "commit" && step != "commit_bind" {
        let _ = backend.shutdown().await;
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("unexpected handover commit step: {step}"),
        ));
    }

    let public = listener.as_ref().map(TcpListener::local_addr).transpose()?;
    backend.activate().await?;

    let control = ControlServer::bind(backend.home(), public)
        .inspect_err(|e| eprintln!("hexu-server: handover control unavailable: {e}"))
        .ok();

    handover::send_json_line(
        &mut xfer,
        &json!({
            "step": "ack",
            "pid": std::process::id(),
        }),
    )
    .await?;

    Ok((backend, listener, public, control))
}

pub async fn run<B: Backend<Config = Launch>>(
    listen: Option<SocketAddr>,
    config: Launch,
) -> io::Result<i32> {
    #[cfg(unix)]
    let (mut terminate, mut interrupt, mut hup) = {
        use tokio::signal::unix::{SignalKind, signal};
        (
            signal(SignalKind::terminate())?,
            signal(SignalKind::interrupt())?,
            signal(SignalKind::hangup())?,
        )
    };
    let stop = async {
        #[cfg(unix)]
        tokio::select! { _ = terminate.recv() => (), _ = interrupt.recv() => () }
        #[cfg(not(unix))]
        let _ = tokio::signal::ctrl_c().await;
    };
    tokio::pin!(stop);

    let launch_template = config.clone();
    let standby_args = config.warm_standby.clone();

    let (mut backend, mut listener, public, mut control, mut ready) =
        if let Some(standby) = standby_args {
            let (backend, listener, public, control) =
                boot_warm_standby::<B>(listen, config, standby).await?;
            if let Some(addr) = public {
                eprintln!(
                    "Listening on {} (PID {}, warm handover)",
                    addr,
                    std::process::id()
                );
            }
            systemd::notify_ready();
            (backend, listener, public, control, true)
        } else {
            let listener = listen.map(bind).transpose()?;
            let public = listener.as_ref().map(TcpListener::local_addr).transpose()?;
            let backend = B::spawn(config, public, false)?;
            let ready = public.is_none();
            let control = if ready {
                systemd::notify_ready();
                ControlServer::bind(backend.home(), public)
                    .inspect_err(|e| eprintln!("hexu-server: handover control unavailable: {e}"))
                    .ok()
            } else {
                None
            };
            (backend, listener, public, control, ready)
        };

    let mut connections = JoinSet::new();
    let deadline = sleep(Duration::from_secs(600));
    tokio::pin!(deadline);
    let mut handover_seq: u64 = 0;
    let mut pending_handover: Option<oneshot::Receiver<HandoverPhase1>> = None;

    let result: io::Result<ExitStatus> = loop {
        let probe = if ready { None } else { backend.endpoint().ok() };
        tokio::select! {
            status = backend.wait() => {
                if let Ok(status) = status {
                    backend.ended(status, ready);
                }
                break status;
            }
            _ = &mut stop => {
                drop(listener.take());
                break backend.shutdown().await;
            }
            _ = async {
                #[cfg(unix)]
                hup.recv().await;
                #[cfg(not(unix))]
                std::future::pending::<()>().await;
            } => {
                if ready && let Err(e) = backend.reload() {
                    eprintln!("hexu-server: reload failed: {e}");
                }
            }
            _ = &mut deadline, if !ready => {
                drop(listener.take());
                backend.shutdown().await?;
                return Err(io::Error::new(io::ErrorKind::TimedOut, "backend did not become healthy"));
            }
            healthy = async {
                if let Some(addr) = probe
                    && let Ok(Ok(())) = timeout(Duration::from_secs(2), B::health_check(addr)).await {
                    return true;
                }
                sleep(Duration::from_millis(20)).await;
                false
            }, if !ready => {
                if !healthy { continue; }
                ready = true;
                control = ControlServer::bind(backend.home(), public)
                    .inspect_err(|e| eprintln!("hexu-server: handover control unavailable: {e}"))
                    .ok();
                systemd::notify_ready();
                eprintln!("Listening on {} (PID {})", public.unwrap(), std::process::id());
            }
            ctrl = async { control.as_ref().unwrap().accept().await }, if ready && control.is_some() => {
                if let Ok(mut peer) = ctrl {
                    let expected_token = control.as_ref().unwrap().token().to_owned();
                    let req = match timeout(Duration::from_secs(5), handover::read_json_line(&mut peer)).await {
                        Ok(Ok(val)) => val,
                        _ => continue,
                    };
                    let token = req["token"].as_str().unwrap_or("");
                    if !handover::constant_time_eq(token, &expected_token) {
                        let _ = handover::send_json_line(
                            &mut peer,
                            &json!({"ok": false, "error": "unauthorized"}),
                        )
                        .await;
                        continue;
                    }
                    match req["op"].as_str() {
                        Some("ping") => {
                            let _ = handover::send_json_line(
                                &mut peer,
                                &json!({
                                    "ok": true,
                                    "pid": std::process::id(),
                                    "listen": public.map(|a| a.to_string()),
                                }),
                            )
                            .await;
                        }
                        Some("handover") => {
                            if pending_handover.is_some() {
                                let _ = handover::send_json_line(
                                    &mut peer,
                                    &json!({
                                        "ok": false,
                                        "rolledBack": true,
                                        "activePid": std::process::id(),
                                        "error": "another warm handover is already in progress",
                                    }),
                                )
                                .await;
                                continue;
                            }
                            let binary = req["binary"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .map(PathBuf::from)
                                .unwrap_or_else(|| launch_template.exe.clone());
                            let timeout_ms = req["timeoutMs"]
                                .as_u64()
                                .unwrap_or(DEFAULT_HANDOVER_TIMEOUT_MS);
                            handover_seq += 1;
                            let seq = handover_seq;
                            let launch_clone = launch_template.clone();
                            let (tx, rx) = oneshot::channel();
                            pending_handover = Some(rx);
                            tokio::spawn(async move {
                                let phase1 = run_phase1_warmup(
                                    launch_clone,
                                    public,
                                    binary,
                                    timeout_ms,
                                    seq,
                                    peer,
                                )
                                .await;
                                let _ = tx.send(phase1);
                            });
                        }
                        _ => {
                            let _ = handover::send_json_line(
                                &mut peer,
                                &json!({"ok": false, "error": "unknown handover op"}),
                            )
                            .await;
                        }
                    }
                }
            }
            phase1 = async { pending_handover.as_mut().unwrap().await }, if pending_handover.is_some() => {
                pending_handover = None;
                let Ok(HandoverPhase1::Ready(mut warmed)) = phase1 else {
                    // Phase 1 rolled back cleanly; old gateway never stopped serving!
                    continue;
                };
                // Phase 2: Atomic socket & ownership cutover.
                let cutover_start = Instant::now();
                let _ = timeout(Duration::from_secs(10), backend.quiesce()).await;

                #[cfg(unix)]
                let commit_res = handover::send_commit_with_fd(
                    &warmed.xfer_stream,
                    &json!({
                        "step": "commit",
                        "listen": public.map(|a| a.to_string()),
                    }),
                    listener.as_ref().map(|l| l.as_fd()),
                )
                .await;

                #[cfg(not(unix))]
                let commit_res = {
                    drop(listener.take());
                    handover::send_json_line(
                        &mut warmed.xfer_stream,
                        &json!({
                            "step": "commit_bind",
                            "listen": public.map(|a| a.to_string()),
                        }),
                    )
                    .await
                };

                let ack_res: io::Result<Value> = match commit_res {
                    Ok(()) => timeout(
                        Duration::from_secs(15),
                        handover::read_json_line(&mut warmed.xfer_stream),
                    )
                    .await
                    .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "handover ack timed out"))
                    .and_then(|r| r),
                    Err(e) => Err(e),
                };

                match ack_res {
                    Ok(ack) if ack["step"].as_str() == Some("ack") => {
                        let cutover_ms = cutover_start.elapsed().as_millis() as u64;
                        systemd::notify_handover(warmed.new_pid);
                        let _ = handover::send_json_line(
                            &mut warmed.caller,
                            &json!({
                                "ok": true,
                                "previousPid": std::process::id(),
                                "newPid": warmed.new_pid,
                                "warmUpMs": warmed.warm_up_ms,
                                "cutoverMs": cutover_ms,
                                "pluginsReady": warmed.plugins_ready,
                            }),
                        )
                        .await;
                        // Handover committed: release our duplicate fd, drain, shut down old backend, exit 0.
                        drop(listener.take());
                        drop(control.take());
                        let _ = backend.shutdown().await;
                        let _ = timeout(Duration::from_secs(1), async {
                            while connections.join_next().await.is_some() {}
                        })
                        .await;
                        return Ok(0);
                    }
                    Ok(_) | Err(_) => {
                        let _ = warmed.standby_child.kill().await;
                        let _ = warmed.standby_child.wait().await;
                        let _ = handover::send_json_line(
                            &mut warmed.caller,
                            &json!({
                                "ok": false,
                                "rolledBack": false,
                                "activePid": std::process::id(),
                                "error": "replacement failed to acknowledge handover activation",
                            }),
                        )
                        .await;
                    }
                }
            }
            accepted = async { listener.as_ref().unwrap().accept().await }, if ready && listener.is_some() => {
                match accepted {
                    Ok((client, _)) => {
                        if let Ok(endpoint) = backend.endpoint() {
                            connections.spawn(forward(client, endpoint));
                        }
                    }
                    Err(e) => {
                        eprintln!("hexu-server: accept: {e}");
                        sleep(Duration::from_millis(100)).await;
                    }
                }
            }
            _ = connections.join_next(), if !connections.is_empty() => {}
        }
    };
    // Let in-flight responses reach clients, including a final write after EOF.
    let _ = timeout(Duration::from_secs(1), async {
        while connections.join_next().await.is_some() {}
    })
    .await;
    result.map(exit_code)
}
