use crate::{
    backend::{Backend, paseo::Launch},
    handover::{
        self, ControlServer, HandoverCapabilities, HandoverFsm, HandoverState, TransferServer,
        WarmStandbyArgs,
    },
    systemd,
};
use hexu_server::traffic::TrafficMetrics;
use serde_json::{Value, json};
#[cfg(unix)]
use std::os::fd::AsFd;
use std::{
    io,
    net::SocketAddr,
    path::PathBuf,
    process::{ExitStatus, Stdio},
    sync::Arc,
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
const HANDOVER_CUTOVER_TIMEOUT: Duration = Duration::from_secs(25);
const HANDOVER_DRAIN_TIMEOUT: Duration = Duration::from_secs(1);

async fn forward(
    mut client: TcpStream,
    endpoint: SocketAddr,
    metrics: Arc<TrafficMetrics>,
) -> io::Result<()> {
    let _guard = metrics.track_connection();
    client.set_nodelay(true)?;
    let mut upstream = match TcpStream::connect(endpoint).await {
        Ok(stream) => stream,
        Err(err) => {
            metrics.record_connection_failure();
            return Err(err);
        }
    };
    upstream.set_nodelay(true)?;
    match copy_bidirectional_with_sizes(&mut client, &mut upstream, BUFFER, BUFFER).await {
        Ok((to_upstream, to_client)) => {
            metrics.record_bidirectional_bytes(to_upstream, to_client);
            Ok(())
        }
        Err(err) => {
            metrics.record_connection_failure();
            Err(err)
        }
    }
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

async fn bind_with_retry(addr: SocketAddr, max_wait: Duration) -> io::Result<TcpListener> {
    let deadline = Instant::now() + max_wait;
    let mut backoff = Duration::from_millis(5);
    loop {
        match bind(addr) {
            Ok(listener) => return Ok(listener),
            Err(e) if e.kind() == io::ErrorKind::AddrInUse && Instant::now() < deadline => {
                sleep(backoff).await;
                backoff = (backoff * 2).min(Duration::from_millis(100));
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
    scm_rights_supported: bool,
    xfer_stream: ControlPeer,
    caller: ControlPeer,
    standby_child: Child,
    _xfer_server: TransferServer,
}

enum HandoverPhase1 {
    Ready(WarmedPeer),
    Failed(String),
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
            let reason = format!("failed to open handover transfer channel: {e}");
            let _ = handover::send_json_line(
                &mut caller,
                &json!({
                    "ok": false,
                    "state": HandoverState::RolledBack.as_str(),
                    "rolledBack": true,
                    "activePid": old_pid,
                    "error": reason,
                }),
            )
            .await;
            return HandoverPhase1::Failed(reason);
        }
    };

    let args = launch.replacement_args(xfer.endpoint(), xfer.token(), public);
    let mut cmd = Command::new(&binary);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .kill_on_drop(false);
    #[cfg(windows)]
    cmd.creation_flags(crate::WINDOWS_DETACHED_BACKGROUND_FLAGS);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let reason = format!("failed to spawn replacement {}: {e}", binary.display());
            let _ = handover::send_json_line(
                &mut caller,
                &json!({
                    "ok": false,
                    "state": HandoverState::RolledBack.as_str(),
                    "rolledBack": true,
                    "activePid": old_pid,
                    "error": reason,
                }),
            )
            .await;
            return HandoverPhase1::Failed(reason);
        }
    };

    let wait_limit = Duration::from_millis(timeout_ms.clamp(1_000, 600_000));
    let expected_token = xfer.token().to_owned();
    let start = Instant::now();

    let outcome: Result<(u32, u64, bool, bool, ControlPeer), String> = tokio::select! {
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
                let scm_rights_supported = msg["capabilities"]["scmRights"]
                    .as_bool()
                    .unwrap_or(cfg!(unix));
                return Ok((new_pid, warm_up_ms, plugins_ready, scm_rights_supported, stream));
            }
        } => accepted,
    };

    match outcome {
        Ok((new_pid, warm_up_ms, plugins_ready, scm_rights_supported, xfer_stream)) => {
            HandoverPhase1::Ready(WarmedPeer {
                new_pid,
                warm_up_ms,
                plugins_ready,
                scm_rights_supported,
                xfer_stream,
                caller,
                standby_child: child,
                _xfer_server: xfer,
            })
        }
        Err(reason) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let _ = handover::send_json_line(
                &mut caller,
                &json!({
                    "ok": false,
                    "state": HandoverState::RolledBack.as_str(),
                    "rolledBack": true,
                    "activePid": old_pid,
                    "error": reason,
                }),
            )
            .await;
            HandoverPhase1::Failed(reason)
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
    mut config: Launch,
    standby: WarmStandbyArgs,
) -> io::Result<(B, Option<TcpListener>, Option<SocketAddr>, Option<ControlServer>)> {
    let warm_start = Instant::now();
    let warm_deadline_at = warm_start + Duration::from_secs(600);
    let ready_server = TransferServer::bind(&config.home, 0).ok();
    config.warm_ready_endpoint = ready_server.as_ref().map(|s| s.endpoint().to_owned());
    let mut backend = B::spawn(config, listen, true)?;
    let deadline = sleep(Duration::from_secs(600));
    tokio::pin!(deadline);

    let handover_token = backend.handover_token().to_owned();
    let mut endpoint_backoff = Duration::from_millis(15);
    let mut legacy_endpoint: Option<SocketAddr> = None;

    let plugins_ready = loop {
        let token = handover_token.as_str();
        let remaining_ms = warm_deadline_at
            .saturating_duration_since(Instant::now())
            .as_millis() as u64;
        if legacy_endpoint.is_none() {
            legacy_endpoint = backend.endpoint().ok();
        }
        let probe = legacy_endpoint;
        tokio::select! {
            status = backend.wait() => {
                let code = status.map(exit_code).unwrap_or(1);
                return Err(io::Error::other(format!("backend exited during warm-up (code {code})")));
            }
            _ = &mut deadline => {
                let _ = backend.shutdown().await;
                return Err(io::Error::new(io::ErrorKind::TimedOut, "backend warm-up timed out"));
            }
            // Primary path: single-shot event-driven readiness push from backend (zero polling).
            pushed = async {
                let Some(server) = ready_server.as_ref() else {
                    return std::future::pending::<io::Result<Value>>().await;
                };
                loop {
                    let mut stream = server.accept().await?;
                    if let Ok(Ok(msg)) = timeout(Duration::from_secs(5), handover::read_json_line(&mut stream)).await {
                        let got = msg["token"].as_str().unwrap_or("");
                        if handover::constant_time_eq(got, token) {
                            return Ok(msg);
                        }
                    }
                }
            } => {
                if let Ok(msg) = pushed {
                    let fatal = msg["fatal"].as_bool().unwrap_or(false);
                    if fatal {
                        let _ = backend.shutdown().await;
                        return Err(io::Error::other(
                            msg["error"]
                                .as_str()
                                .unwrap_or("required plugin failed during warm-up")
                                .to_owned(),
                        ));
                    }
                    if msg["ready"].as_bool().unwrap_or(false) {
                        break msg["plugins"]["ready"].as_bool().unwrap_or(true);
                    }
                }
            }
            // Fallback for older/mock backends without push notification: single-shot HTTP wait.
            fallback = async {
                if let Some(addr) = probe {
                    let res = B::warm_ready(addr, token, remaining_ms.max(1_000)).await;
                    if res.is_err() {
                        sleep(Duration::from_millis(50)).await;
                    }
                    return Some(res);
                }
                sleep(endpoint_backoff).await;
                endpoint_backoff = (endpoint_backoff * 2).min(Duration::from_millis(250));
                None
            } => {
                match fallback {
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
    drop(ready_server);

    let caps = HandoverCapabilities::detect();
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
            "capabilities": caps.to_json(),
        }),
    )
    .await?;

    #[cfg(unix)]
    let (commit_msg, mut listener) = timeout(
        Duration::from_secs(30),
        handover::recv_commit_with_fd(&xfer),
    )
    .await
    .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "timed out waiting for handover commit"))??;

    #[cfg(not(unix))]
    let (commit_msg, mut listener): (Value, Option<TcpListener>) = {
        let msg = timeout(Duration::from_secs(30), handover::read_json_line(&mut xfer))
            .await
            .map_err(|_| {
                io::Error::new(io::ErrorKind::TimedOut, "timed out waiting for handover commit")
            })??;
        (msg, None)
    };

    let step = commit_msg["step"].as_str().unwrap_or("");
    if step != "commit" && step != "commit_bind" {
        let _ = backend.shutdown().await;
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("unexpected handover commit step: {step}"),
        ));
    }
    if step == "commit_bind" && listener.is_none() {
        let bind_addr = commit_msg["listen"]
            .as_str()
            .and_then(|s| s.parse::<SocketAddr>().ok())
            .or(listen);
        if let Some(addr) = bind_addr {
            listener = Some(bind_with_retry(addr, Duration::from_secs(5)).await?);
        }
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
    let traffic_metrics = Arc::new(TrafficMetrics::new());
    let deadline = sleep(Duration::from_secs(600));
    tokio::pin!(deadline);
    let mut handover_fsm = HandoverFsm::new(HandoverCapabilities::detect());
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
                                    "state": handover_fsm.state().as_str(),
                                    "capabilities": handover_fsm.capabilities().to_json(),
                                    "listen": public.map(|a| a.to_string()),
                                }),
                            )
                            .await;
                        }
                        Some("handover") => {
                            let binary = req["binary"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .map(PathBuf::from)
                                .unwrap_or_else(|| launch_template.exe.clone());
                            let timeout_ms = req["timeoutMs"]
                                .as_u64()
                                .unwrap_or(DEFAULT_HANDOVER_TIMEOUT_MS);
                            let wait_limit = Duration::from_millis(timeout_ms.clamp(1_000, 600_000));
                            let seq = match handover_fsm.begin_warming(Instant::now(), wait_limit) {
                                Ok(seq) => seq,
                                Err(err) => {
                                    let _ = handover::send_json_line(
                                        &mut peer,
                                        &json!({
                                            "ok": false,
                                            "state": handover_fsm.state().as_str(),
                                            "rolledBack": true,
                                            "activePid": std::process::id(),
                                            "error": err,
                                        }),
                                    )
                                    .await;
                                    continue;
                                }
                            };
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
                let mut warmed = match phase1 {
                    Ok(HandoverPhase1::Ready(warmed)) => warmed,
                    Ok(HandoverPhase1::Failed(reason)) => {
                        let _ = handover_fsm.rollback(reason);
                        continue;
                    }
                    Err(_) => {
                        let _ = handover_fsm.rollback("warm-up worker channel closed");
                        continue;
                    }
                };
                if let Err(err) = handover_fsm.mark_ready(Instant::now(), HANDOVER_CUTOVER_TIMEOUT) {
                    let _ = warmed.standby_child.kill().await;
                    let _ = warmed.standby_child.wait().await;
                    let _ = handover::send_json_line(
                        &mut warmed.caller,
                        &json!({
                            "ok": false,
                            "state": handover_fsm.state().as_str(),
                            "rolledBack": true,
                            "activePid": std::process::id(),
                            "error": err,
                        }),
                    )
                    .await;
                    continue;
                }

                // Phase 2: Atomic socket & ownership cutover gated by host SCM_RIGHTS capability.
                let cutover_start = Instant::now();
                let use_scm_rights = handover_fsm.capabilities().scm_rights && warmed.scm_rights_supported;
                let _ = timeout(Duration::from_secs(10), backend.quiesce()).await;

                let commit_res = if use_scm_rights {
                    #[cfg(unix)]
                    {
                        handover::send_commit_with_fd(
                            &warmed.xfer_stream,
                            &json!({
                                "step": "commit",
                                "listen": public.map(|a| a.to_string()),
                            }),
                            listener.as_ref().map(|l| l.as_fd()),
                        )
                        .await
                    }
                    #[cfg(not(unix))]
                    {
                        unreachable!("scm_rights capability is false on non-Unix")
                    }
                } else {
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

                let ack_wait = handover_fsm
                    .remaining_cutover(Instant::now())
                    .min(Duration::from_secs(15));
                let ack_res: io::Result<Value> = match commit_res {
                    Ok(()) => timeout(
                        ack_wait,
                        handover::read_json_line(&mut warmed.xfer_stream),
                    )
                    .await
                    .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "handover ack timed out"))
                    .and_then(|r| r),
                    Err(e) => Err(e),
                };

                match ack_res {
                    Ok(ack) if ack["step"].as_str() == Some("ack") => {
                        if let Err(err) = handover_fsm.commit_handover(Instant::now(), HANDOVER_DRAIN_TIMEOUT) {
                            let _ = warmed.standby_child.kill().await;
                            let _ = warmed.standby_child.wait().await;
                            if listener.is_none()
                                && let Some(addr) = public
                            {
                                listener = bind_with_retry(addr, Duration::from_secs(2)).await.ok();
                            }
                            let _ = handover::send_json_line(
                                &mut warmed.caller,
                                &json!({
                                    "ok": false,
                                    "state": handover_fsm.state().as_str(),
                                    "rolledBack": listener.is_some() || public.is_none(),
                                    "activePid": std::process::id(),
                                    "error": err,
                                }),
                            )
                            .await;
                            continue;
                        }
                        let cutover_ms = cutover_start.elapsed().as_millis() as u64;
                        systemd::notify_handover(warmed.new_pid);
                        let _ = handover::send_json_line(
                            &mut warmed.caller,
                            &json!({
                                "ok": true,
                                "state": handover_fsm.state().as_str(),
                                "previousPid": std::process::id(),
                                "newPid": warmed.new_pid,
                                "warmUpMs": warmed.warm_up_ms,
                                "cutoverMs": cutover_ms,
                                "pluginsReady": warmed.plugins_ready,
                                "scmRightsUsed": use_scm_rights,
                            }),
                        )
                        .await;
                        // Handover committed: transition to Draining, release fd, drain, exit 0.
                        let _ = handover_fsm.begin_draining();
                        drop(listener.take());
                        drop(control.take());
                        let _ = backend.shutdown().await;
                        let drain_wait = handover_fsm.remaining_drain(Instant::now());
                        let _ = timeout(drain_wait, async {
                            while connections.join_next().await.is_some() {}
                        })
                        .await;
                        return Ok(0);
                    }
                    Ok(_) | Err(_) => {
                        let _ = warmed.standby_child.kill().await;
                        let _ = warmed.standby_child.wait().await;
                        let _ = handover_fsm.rollback("replacement failed to acknowledge handover activation");
                        if listener.is_none()
                            && let Some(addr) = public
                        {
                            listener = bind_with_retry(addr, Duration::from_secs(2)).await.ok();
                        }
                        let _ = handover::send_json_line(
                            &mut warmed.caller,
                            &json!({
                                "ok": false,
                                "state": handover_fsm.state().as_str(),
                                "rolledBack": listener.is_some() || public.is_none(),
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
                            connections.spawn(forward(
                                client,
                                endpoint,
                                Arc::clone(&traffic_metrics),
                            ));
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
