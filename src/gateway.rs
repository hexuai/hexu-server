use crate::{
    backend::{Backend, paseo::Launch},
    handover::{
        self, AbortFenceOutcome, CasClaimOutcome, CommitReceipt, CommitReceiptMatch,
        ControlServer, HandoverCapabilities, HandoverFsm, HandoverState, TransferServer,
        WarmStandbyArgs,
    },
    systemd,
};
use hexu_server::traffic::TrafficMetrics;
use serde_json::{Value, json};
#[cfg(unix)]
use std::os::fd::AsFd;
use std::{
    env, io,
    net::SocketAddr,
    path::{Path, PathBuf},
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
const DEFAULT_HANDOVER_QUIESCE_TIMEOUT: Duration = Duration::from_secs(10);
const DEFAULT_HANDOVER_ACK_TIMEOUT: Duration = Duration::from_secs(15);
const DEFAULT_HANDOVER_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
const COMMIT_RESOLUTION_POLL_INTERVAL: Duration = Duration::from_millis(25);

fn env_duration_ms(name: &str, default: Duration, min_ms: u64, max_ms: u64) -> Duration {
    env::var(name)
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .map(|ms| Duration::from_millis(ms.clamp(min_ms, max_ms)))
        .unwrap_or(default)
}

fn handover_quiesce_timeout() -> Duration {
    env_duration_ms(
        "HEXU_HANDOVER_QUIESCE_TIMEOUT_MS",
        DEFAULT_HANDOVER_QUIESCE_TIMEOUT,
        100,
        60_000,
    )
}

fn handover_ack_timeout() -> Duration {
    env_duration_ms(
        "HEXU_HANDOVER_ACK_TIMEOUT_MS",
        DEFAULT_HANDOVER_ACK_TIMEOUT,
        100,
        60_000,
    )
}

fn handover_drain_timeout() -> Duration {
    env_duration_ms(
        "HEXU_HANDOVER_DRAIN_TIMEOUT_MS",
        DEFAULT_HANDOVER_DRAIN_TIMEOUT,
        100,
        30_000,
    )
}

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
    handover_epoch: u64,
    candidate_id: String,
    predecessor_cas_version: u64,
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
    Failed {
        reason: String,
        handover_epoch: u64,
        candidate_id: String,
        predecessor_cas_version: u64,
        caller: ControlPeer,
    },
}

enum CommitResolution {
    Committed {
        receipt: CommitReceipt,
        resolved_via_receipt: bool,
        readiness_error: Option<String>,
    },
    Superseded(CommitReceipt),
    NotCommitted {
        reason: String,
        abort_fence_cas: Option<u64>,
    },
}

/// Deterministically resolves whether `(target_epoch, expected_candidate_id, predecessor_cas_version)`
/// durably committed ownership. Never relies on epoch number alone or a bare read of the old
/// CAS version: if no committed receipt appears before deadline or candidate exit, atomically
/// writes a durable abort fence (`cas_abort_fence`) invalidating any delayed candidate CAS!
#[allow(clippy::too_many_arguments)]
async fn resolve_commit_outcome(
    home: &Path,
    target_epoch: u64,
    expected_candidate_id: &str,
    predecessor_cas_version: u64,
    expected_pid: u32,
    public: Option<SocketAddr>,
    standby_child: &mut Child,
    max_wait: Duration,
) -> CommitResolution {
    let deadline = Instant::now() + max_wait;
    let mut exit_reason: Option<String> = None;

    loop {
        match handover::verify_commit_receipt(
            home,
            target_epoch,
            expected_candidate_id,
            predecessor_cas_version,
            expected_pid,
        ) {
            Ok(CommitReceiptMatch::Matched(receipt)) => {
                // Control is published only after backend activation completes.
                let mut ready = false;
                if let Ok(record) = handover::read_record(home)
                    && record.pid == expected_pid
                    && record.handover_epoch == target_epoch
                    && record.candidate_id.as_deref() == Some(expected_candidate_id)
                {
                    ready = handover::ping_control(&record, Duration::from_millis(500))
                        .await
                        .is_ok();
                }
                if ready
                    || Instant::now() >= deadline
                    || matches!(standby_child.try_wait(), Ok(Some(_)))
                {
                    return CommitResolution::Committed {
                        receipt,
                        resolved_via_receipt: true,
                        readiness_error: (!ready).then(|| {
                            "ownership committed; replacement readiness unconfirmed".into()
                        }),
                    };
                }
            }
            Ok(CommitReceiptMatch::Superseded(receipt)) => {
                return CommitResolution::Superseded(receipt);
            }
            Ok(CommitReceiptMatch::Aborted(fence)) => {
                return CommitResolution::NotCommitted {
                    reason: format!(
                        "handover invalidated by durable abort fence (casVersion {})",
                        fence.cas_version
                    ),
                    abort_fence_cas: Some(fence.cas_version),
                };
            }
            Ok(CommitReceiptMatch::Claiming(_) | CommitReceiptMatch::NotCommitted) | Err(_) => {}
        }

        if let Ok(Some(status)) = standby_child.try_wait() {
            exit_reason = Some(format!(
                "replacement exited ({status}) without persisting durable owner-swap commit receipt"
            ));
            break;
        }
        if Instant::now() >= deadline {
            exit_reason = Some(
                "timed out waiting for durable owner-swap commit receipt from replacement"
                    .to_owned(),
            );
            break;
        }
        sleep(COMMIT_RESOLUTION_POLL_INTERVAL).await;
    }

    // Atomically write a durable abort fence under exclusive lock BEFORE concluding NotCommitted.
    // If the expected candidate raced and committed right before our lock, cas_abort_fence returns
    // AlreadyCommitted so we NEVER discard a committed successor or allow split-brain!
    match handover::cas_abort_fence(
        home,
        target_epoch,
        expected_candidate_id,
        predecessor_cas_version,
        std::process::id(),
        public.map(|a| a.to_string()),
    ) {
        Ok(AbortFenceOutcome::AlreadyCommitted(receipt)) => CommitResolution::Committed {
            receipt,
            resolved_via_receipt: true,
            readiness_error: Some("ownership committed; replacement readiness unconfirmed".into()),
        },
        Ok(AbortFenceOutcome::ClaimNotCommitted(receipt)) => CommitResolution::NotCommitted {
            reason: exit_reason.unwrap_or_else(|| {
                format!(
                    "replacement claimed CAS (casVersion {}, status {}) without completing commit",
                    receipt.cas_version,
                    receipt.status.as_str()
                )
            }),
            abort_fence_cas: Some(receipt.cas_version),
        },
        Ok(AbortFenceOutcome::Superseded(receipt)) => CommitResolution::Superseded(receipt),
        Ok(AbortFenceOutcome::AbortFenced(fence)) => CommitResolution::NotCommitted {
            reason: exit_reason.unwrap_or_else(|| "handover aborted via durable fence".to_owned()),
            abort_fence_cas: Some(fence.cas_version),
        },
        Err(err) => CommitResolution::NotCommitted {
            reason: format!(
                "{}; failed to persist durable abort fence: {err}",
                exit_reason.unwrap_or_else(|| "handover commit resolution failed".to_owned())
            ),
            abort_fence_cas: None,
        },
    }
}

/// Verifies old-owner listener and backend socket liveness independently before reporting a clean rollback.
async fn verify_old_owner_healthy<B: Backend<Config = Launch>>(
    public: Option<SocketAddr>,
    listener: &Option<TcpListener>,
    backend: &B,
) -> bool {
    if public.is_some() && listener.is_none() {
        return false;
    }
    if public.is_none() {
        return true;
    }
    let Ok(endpoint) = backend.endpoint() else {
        return false;
    };
    matches!(
        timeout(Duration::from_secs(2), TcpStream::connect(endpoint)).await,
        Ok(Ok(_))
    )
}

/// Phase 1 warm-up runs concurrently with live traffic: old server keeps accepting new connections.
#[allow(clippy::too_many_arguments)]
async fn run_phase1_warmup(
    launch: Launch,
    public: Option<SocketAddr>,
    binary: PathBuf,
    timeout_ms: u64,
    seq: u64,
    handover_epoch: u64,
    candidate_id: String,
    predecessor_cas_version: u64,
    caller: ControlPeer,
) -> HandoverPhase1 {
    let xfer = match TransferServer::bind(&launch.home, seq) {
        Ok(x) => x,
        Err(e) => {
            return HandoverPhase1::Failed {
                reason: format!("failed to open handover transfer channel: {e}"),
                handover_epoch,
                candidate_id,
                predecessor_cas_version,
                caller,
            };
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
            return HandoverPhase1::Failed {
                reason: format!("failed to spawn replacement {}: {e}", binary.display()),
                handover_epoch,
                candidate_id,
                predecessor_cas_version,
                caller,
            };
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
                handover_epoch,
                candidate_id,
                predecessor_cas_version,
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
            HandoverPhase1::Failed {
                reason,
                handover_epoch,
                candidate_id,
                predecessor_cas_version,
                caller,
            }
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

/// Boots a standby backend, receives the listener fd and fenced
/// `(handoverEpoch, candidateId, predecessorCasVersion)`, wins atomic durable CAS BEFORE
/// activating backend, and acknowledges cutover.
async fn boot_warm_standby<B: Backend<Config = Launch>>(
    listen: Option<SocketAddr>,
    mut config: Launch,
    standby: WarmStandbyArgs,
) -> io::Result<(
    B,
    Option<TcpListener>,
    Option<SocketAddr>,
    Option<ControlServer>,
    u64,
    u64,
    Option<String>,
)> {
    if listen.is_none() {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "warm handover requires a gateway-managed TCP listener; a cold restart is required",
        ));
    }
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
    let handover_epoch = commit_msg["handoverEpoch"]
        .as_u64()
        .filter(|&v| v > 0)
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "missing or invalid handoverEpoch in commit frame",
            )
        })?;
    let candidate_id = commit_msg["candidateId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "missing or invalid candidateId in commit frame",
            )
        })?
        .to_owned();
    let predecessor_cas_version = commit_msg["predecessorCasVersion"]
        .as_u64()
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "missing predecessorCasVersion in commit frame",
            )
        })?;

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

    // Step 1: Win atomic durable CAS (`Claiming`) for (expectedCandidateId, predecessorCasVersion)
    // BEFORE activating backend. If a durable abort fence or another candidate already advanced
    // CAS, this candidate MUST NOT activate!
    let claim_outcome = handover::cas_claim_ownership(
        backend.home(),
        handover_epoch,
        &candidate_id,
        predecessor_cas_version,
        std::process::id(),
        public.map(|a| a.to_string()),
    )?;
    let claimed_receipt = match claim_outcome {
        CasClaimOutcome::Claimed(receipt) => receipt,
        CasClaimOutcome::Conflict(existing) => {
            let reason = format!(
                "CAS conflict for candidate {candidate_id} (expected predecessorCasVersion {predecessor_cas_version}, found {:?})",
                existing.as_ref().map(|r| (
                    r.cas_version,
                    r.status.as_str(),
                    r.candidate_id.as_str()
                ))
            );
            let _ = backend.shutdown().await;
            let _ = handover::send_json_line(
                &mut xfer,
                &json!({
                    "step": "nack",
                    "pid": std::process::id(),
                    "handoverEpoch": handover_epoch,
                    "candidateId": candidate_id,
                    "predecessorCasVersion": predecessor_cas_version,
                    "error": reason,
                }),
            )
            .await;
            return Err(io::Error::new(io::ErrorKind::AlreadyExists, reason));
        }
    };

    // Persist committed ownership before the backend can start side effects.
    let committed_receipt =
        match handover::finalize_commit_ownership(backend.home(), &claimed_receipt) {
            Ok(receipt) => receipt,
            Err(err) => {
                let _ = backend.shutdown().await;
                let _ = handover::send_json_line(
                    &mut xfer,
                    &json!({
                        "step": "nack",
                        "pid": std::process::id(),
                        "handoverEpoch": handover_epoch,
                        "candidateId": candidate_id,
                        "predecessorCasVersion": predecessor_cas_version,
                        "error": err.to_string(),
                    }),
                )
                .await;
                return Err(err);
            }
        };

    // Wait for backend readiness after ownership has committed.
    if let Err(err) = backend
        .activate(handover_epoch, &candidate_id, predecessor_cas_version)
        .await
    {
        let _ = backend.shutdown().await;
        let _ = handover::send_json_line(
            &mut xfer,
            &json!({
                "step": "nack",
                "pid": std::process::id(),
                "handoverEpoch": handover_epoch,
                "candidateId": candidate_id,
                "predecessorCasVersion": predecessor_cas_version,
                "casVersion": committed_receipt.cas_version,
                "error": err.to_string(),
            }),
        )
        .await;
        return Err(err);
    }

    let control = ControlServer::bind(
        backend.home(),
        public,
        handover_epoch,
        Some(candidate_id.clone()),
    )
    .inspect_err(|e| eprintln!("hexu-server: handover control unavailable: {e}"))
    .ok();

    // Durable commit receipt is persisted and backend is activated. If writing ACK fails
    // (for example, old gateway's ACK wait already expired and fell through to CAS receipt
    // resolution), keep serving rather than crashing the newly committed owner.
    if let Err(err) = handover::send_json_line(
        &mut xfer,
        &json!({
            "step": "ack",
            "pid": std::process::id(),
            "handoverEpoch": handover_epoch,
            "candidateId": candidate_id,
            "predecessorCasVersion": predecessor_cas_version,
            "casVersion": committed_receipt.cas_version,
        }),
    )
    .await
    {
        eprintln!(
            "hexu-server: handover ack write failed after durable commit receipt persisted: {err}"
        );
    }

    Ok((
        backend,
        listener,
        public,
        control,
        handover_epoch,
        committed_receipt.cas_version,
        Some(candidate_id),
    ))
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

    let (
        mut backend,
        mut listener,
        public,
        mut control,
        mut ready,
        initial_epoch,
        initial_cas,
        active_candidate,
    ) = if let Some(standby) = standby_args {
        let (backend, listener, public, control, epoch, cas_version, candidate) =
            boot_warm_standby::<B>(listen, config, standby).await?;
        if let Some(addr) = public {
            eprintln!(
                "Listening on {} (PID {}, warm handover epoch {}, cas {})",
                addr,
                std::process::id(),
                epoch,
                cas_version
            );
        }
        systemd::notify_ready();
        (
            backend,
            listener,
            public,
            control,
            true,
            epoch,
            cas_version,
            candidate,
        )
    } else {
        let listener = listen.map(bind).transpose()?;
        let public = listener.as_ref().map(TcpListener::local_addr).transpose()?;
        let owner =
            handover::initial_ownership_state(&config.home, public.map(|addr| addr.to_string()))?;
        let epoch = owner.owner_epoch;
        let cas_version = owner.cas_version;
        let candidate = Some(owner.owner_candidate_id);
        let backend = B::spawn(config, public, false)?;
        let ready = public.is_none();
        let control = if ready {
            systemd::notify_ready();
            ControlServer::bind(backend.home(), public, epoch, candidate.clone())
                .inspect_err(|e| eprintln!("hexu-server: handover control unavailable: {e}"))
                .ok()
        } else {
            None
        };
        (
            backend,
            listener,
            public,
            control,
            ready,
            epoch,
            cas_version,
            candidate,
        )
    };

    let mut connections = JoinSet::new();
    let traffic_metrics = Arc::new(TrafficMetrics::new());
    let deadline = sleep(Duration::from_secs(600));
    tokio::pin!(deadline);
    let mut handover_fsm =
        HandoverFsm::new(HandoverCapabilities::detect(), initial_epoch, initial_cas);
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
                control = ControlServer::bind(
                    backend.home(),
                    public,
                    handover_fsm.epoch(),
                    active_candidate.clone(),
                )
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
                                    "handoverEpoch": handover_fsm.epoch(),
                                    "casVersion": handover_fsm.cas_version(),
                                    "candidateId": active_candidate,
                                    "capabilities": handover_fsm.capabilities().to_json(),
                                    "listen": public.map(|a| a.to_string()),
                                }),
                            )
                            .await;
                        }
                        Some("handover") => {
                            if public.is_none() {
                                let _ = handover::send_json_line(
                                    &mut peer,
                                    &json!({
                                        "ok": false,
                                        "rolledBack": false,
                                        "restartRequired": true,
                                        "error": "warm handover requires a gateway-managed TCP listener; a cold restart is required",
                                    }),
                                ).await;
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
                            let wait_limit = Duration::from_millis(timeout_ms.clamp(1_000, 600_000));
                            let (seq, target_epoch, candidate_id, predecessor_cas) =
                                match handover_fsm.begin_warming(Instant::now(), wait_limit) {
                                    Ok(started) => started,
                                    Err(err) => {
                                        let _ = handover::send_json_line(
                                            &mut peer,
                                            &json!({
                                                "ok": false,
                                                "state": handover_fsm.state().as_str(),
                                                "rolledBack": false,
                                                "busy": handover_fsm.state() != HandoverState::Degraded,
                                                "restartRequired": handover_fsm.state() == HandoverState::Degraded,
                                                "activePid": std::process::id(),
                                                "handoverEpoch": handover_fsm.epoch(),
                                                "casVersion": handover_fsm.cas_version(),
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
                                    target_epoch,
                                    candidate_id,
                                    predecessor_cas,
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
                    Ok(HandoverPhase1::Failed {
                        reason,
                        handover_epoch,
                        candidate_id,
                        predecessor_cas_version,
                        mut caller,
                    }) => {
                        // Require BOTH positive durable abort-fence evidence AND verified
                        // old-owner listener + backend health before claiming rolledBack: true.
                        let fence = handover::cas_abort_fence(
                            backend.home(),
                            handover_epoch,
                            &candidate_id,
                            predecessor_cas_version,
                            std::process::id(),
                            public.map(|a| a.to_string()),
                        );
                        let (fence_ok, fence_cas, superseded_pid) = match fence {
                            Ok(AbortFenceOutcome::AbortFenced(r)) => {
                                handover_fsm.advance_cas_version(r.cas_version);
                                (true, Some(r.cas_version), None)
                            }
                            Ok(AbortFenceOutcome::AlreadyCommitted(r))
                            | Ok(AbortFenceOutcome::Superseded(r))
                            | Ok(AbortFenceOutcome::ClaimNotCommitted(r)) => {
                                handover_fsm.advance_cas_version(r.cas_version);
                                (false, Some(r.cas_version), Some(r.owner_pid))
                            }
                            Err(_) => (false, None, None),
                        };
                        let old_healthy =
                            verify_old_owner_healthy(public, &listener, &backend).await;
                        let cleanly_rolled_back = fence_ok && old_healthy;
                        if cleanly_rolled_back {
                            let _ = handover_fsm.rollback(reason.clone());
                        } else {
                            let _ = handover_fsm.mark_degraded(reason.clone());
                        }
                        let _ = handover::send_json_line(
                            &mut caller,
                            &json!({
                                "ok": false,
                                "state": if cleanly_rolled_back { HandoverState::RolledBack.as_str() } else { HandoverState::Degraded.as_str() },
                                "rolledBack": cleanly_rolled_back,
                                "restartRequired": !cleanly_rolled_back,
                                "oldOwnerHealthy": old_healthy,
                                "activePid": superseded_pid.unwrap_or_else(std::process::id),
                                "handoverEpoch": handover_epoch,
                                "candidateId": candidate_id,
                                "predecessorCasVersion": predecessor_cas_version,
                                "abortFenceCasVersion": fence_cas,
                                "error": reason,
                            }),
                        )
                        .await;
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
                    let fence = handover::cas_abort_fence(
                        backend.home(),
                        warmed.handover_epoch,
                        &warmed.candidate_id,
                        warmed.predecessor_cas_version,
                        std::process::id(),
                        public.map(|a| a.to_string()),
                    );
                    let (fence_ok, fence_cas) = match fence {
                        Ok(AbortFenceOutcome::AbortFenced(r)) => {
                            handover_fsm.advance_cas_version(r.cas_version);
                            (true, Some(r.cas_version))
                        }
                        Ok(AbortFenceOutcome::AlreadyCommitted(r))
                        | Ok(AbortFenceOutcome::Superseded(r))
                        | Ok(AbortFenceOutcome::ClaimNotCommitted(r)) => {
                            handover_fsm.advance_cas_version(r.cas_version);
                            (false, Some(r.cas_version))
                        }
                        Err(_) => (false, None),
                    };
                    let old_healthy = verify_old_owner_healthy(public, &listener, &backend).await;
                    let cleanly_rolled_back = fence_ok && old_healthy;
                    let _ = handover::send_json_line(
                        &mut warmed.caller,
                        &json!({
                            "ok": false,
                            "state": if cleanly_rolled_back { HandoverState::RolledBack.as_str() } else { HandoverState::Degraded.as_str() },
                            "rolledBack": cleanly_rolled_back,
                            "restartRequired": !cleanly_rolled_back,
                            "oldOwnerHealthy": old_healthy,
                            "activePid": std::process::id(),
                            "handoverEpoch": warmed.handover_epoch,
                            "candidateId": warmed.candidate_id,
                            "predecessorCasVersion": warmed.predecessor_cas_version,
                            "abortFenceCasVersion": fence_cas,
                            "error": err,
                        }),
                    )
                    .await;
                    continue;
                }

                // Pre-quiesce deadline check: write durable abort fence AND verify old-owner
                // health before reporting a clean pre-quiesce rollback.
                if let Err(err) = handover_fsm.begin_quiesce(Instant::now()) {
                    let _ = warmed.standby_child.kill().await;
                    let _ = warmed.standby_child.wait().await;
                    let fence = handover::cas_abort_fence(
                        backend.home(),
                        warmed.handover_epoch,
                        &warmed.candidate_id,
                        warmed.predecessor_cas_version,
                        std::process::id(),
                        public.map(|a| a.to_string()),
                    );
                    let (fence_ok, fence_cas) = match fence {
                        Ok(AbortFenceOutcome::AbortFenced(r)) => {
                            handover_fsm.advance_cas_version(r.cas_version);
                            (true, Some(r.cas_version))
                        }
                        Ok(AbortFenceOutcome::AlreadyCommitted(r))
                        | Ok(AbortFenceOutcome::Superseded(r))
                        | Ok(AbortFenceOutcome::ClaimNotCommitted(r)) => {
                            handover_fsm.advance_cas_version(r.cas_version);
                            (false, Some(r.cas_version))
                        }
                        Err(_) => (false, None),
                    };
                    let old_healthy = verify_old_owner_healthy(public, &listener, &backend).await;
                    let cleanly_rolled_back = fence_ok && old_healthy;
                    let _ = handover::send_json_line(
                        &mut warmed.caller,
                        &json!({
                            "ok": false,
                            "state": if cleanly_rolled_back { HandoverState::RolledBack.as_str() } else { HandoverState::Degraded.as_str() },
                            "rolledBack": cleanly_rolled_back,
                            "restartRequired": !cleanly_rolled_back,
                            "oldOwnerHealthy": old_healthy,
                            "activePid": std::process::id(),
                            "handoverEpoch": warmed.handover_epoch,
                            "candidateId": warmed.candidate_id,
                            "predecessorCasVersion": warmed.predecessor_cas_version,
                            "abortFenceCasVersion": fence_cas,
                            "error": err,
                        }),
                    )
                    .await;
                    continue;
                }

                // Phase 2: Quiesce old backend (established WS/TP3 sessions receive daemon_handover
                // + close 1012 to reconnect), transfer listening socket via SCM_RIGHTS, and require
                // a durable CAS owner-swap commit receipt fenced by
                // (handoverEpoch, expectedCandidateId, predecessorCasVersion).
                let cutover_start = Instant::now();
                let use_scm_rights =
                    handover_fsm.capabilities().scm_rights && warmed.scm_rights_supported;

                let quiesce_res = timeout(
                    handover_quiesce_timeout(),
                    backend.quiesce(
                        warmed.handover_epoch,
                        &warmed.candidate_id,
                        warmed.predecessor_cas_version,
                    ),
                )
                .await
                .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "warm quiesce timed out"))
                .and_then(|r| r);

                if let Err(err) = quiesce_res {
                    let _ = warmed.standby_child.kill().await;
                    let _ = warmed.standby_child.wait().await;
                    let reason = format!("warm quiesce failed: {err}");
                    let _ = handover_fsm.mark_degraded(reason.clone());
                    let _ = handover::send_json_line(
                        &mut warmed.caller,
                        &json!({
                            "ok": false,
                            "state": handover_fsm.state().as_str(),
                            "rolledBack": false,
                            "restartRequired": true,
                            "activePid": std::process::id(),
                            "handoverEpoch": warmed.handover_epoch,
                            "candidateId": warmed.candidate_id,
                            "predecessorCasVersion": warmed.predecessor_cas_version,
                            "error": reason,
                        }),
                    )
                    .await;
                    continue;
                }

                let commit_payload = json!({
                    "step": if use_scm_rights { "commit" } else { "commit_bind" },
                    "handoverEpoch": warmed.handover_epoch,
                    "candidateId": warmed.candidate_id,
                    "predecessorCasVersion": warmed.predecessor_cas_version,
                    "listen": public.map(|a| a.to_string()),
                });
                let commit_res = if use_scm_rights {
                    #[cfg(unix)]
                    {
                        handover::send_commit_with_fd(
                            &warmed.xfer_stream,
                            &commit_payload,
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
                    handover::send_json_line(&mut warmed.xfer_stream, &commit_payload).await
                };

                let ack_wait = handover_fsm
                    .remaining_cutover(Instant::now())
                    .min(handover_ack_timeout());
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

                // Require a durable Committed CAS receipt matching
                // (handoverEpoch, expectedCandidateId, predecessorCasVersion, newPid).
                // On NACK or ambiguous ACK, resolve via durable CAS + abort fence before any action.
                let resolution = match ack_res {
                    Ok(ack)
                        if ack["step"].as_str() == Some("ack")
                            && ack["pid"].as_u64() == Some(u64::from(warmed.new_pid))
                            && ack["handoverEpoch"].as_u64() == Some(warmed.handover_epoch)
                            && ack["predecessorCasVersion"].as_u64()
                                == Some(warmed.predecessor_cas_version)
                            && ack["candidateId"]
                                .as_str()
                                .is_some_and(|c| handover::constant_time_eq(c, &warmed.candidate_id)) =>
                    {
                        match handover::verify_commit_receipt(
                            backend.home(),
                            warmed.handover_epoch,
                            &warmed.candidate_id,
                            warmed.predecessor_cas_version,
                            warmed.new_pid,
                        ) {
                            Ok(CommitReceiptMatch::Matched(receipt)) => CommitResolution::Committed {
                                receipt,
                                resolved_via_receipt: false,
                                readiness_error: None,
                            },
                            Ok(CommitReceiptMatch::Superseded(receipt)) => {
                                CommitResolution::Superseded(receipt)
                            }
                            Ok(CommitReceiptMatch::Aborted(fence)) => CommitResolution::NotCommitted {
                                reason: format!(
                                    "handover invalidated by durable abort fence (casVersion {})",
                                    fence.cas_version
                                ),
                                abort_fence_cas: Some(fence.cas_version),
                            },
                            Ok(CommitReceiptMatch::Claiming(_) | CommitReceiptMatch::NotCommitted) | Err(_) => {
                                resolve_commit_outcome(
                                    backend.home(),
                                    warmed.handover_epoch,
                                    &warmed.candidate_id,
                                    warmed.predecessor_cas_version,
                                    warmed.new_pid,
                                    public,
                                    &mut warmed.standby_child,
                                    Duration::from_millis(500),
                                )
                                .await
                            }
                        }
                    }
                    Ok(nack) if nack["step"].as_str() == Some("nack") => {
                        let nack_err = nack["error"]
                            .as_str()
                            .unwrap_or("replacement rejected handover activation")
                            .to_owned();
                        // Even on NACK, execute atomic durable abort fence to prevent any
                        // delayed candidate CAS from committing later.
                        match handover::cas_abort_fence(
                            backend.home(),
                            warmed.handover_epoch,
                            &warmed.candidate_id,
                            warmed.predecessor_cas_version,
                            std::process::id(),
                            public.map(|a| a.to_string()),
                        ) {
                            Ok(AbortFenceOutcome::AbortFenced(fence)) => {
                                CommitResolution::NotCommitted {
                                    reason: nack_err,
                                    abort_fence_cas: Some(fence.cas_version),
                                }
                            }
                            Ok(AbortFenceOutcome::AlreadyCommitted(receipt)) => {
                                CommitResolution::Committed {
                                    receipt,
                                    resolved_via_receipt: true,
                                    readiness_error: Some(nack_err),
                                }
                            }
                            Ok(AbortFenceOutcome::ClaimNotCommitted(receipt)) => {
                                CommitResolution::NotCommitted {
                                    reason: format!(
                                        "replacement failed activation (casVersion {}, status {}): {nack_err}",
                                        receipt.cas_version,
                                        receipt.status.as_str()
                                    ),
                                    abort_fence_cas: Some(receipt.cas_version),
                                }
                            }
                            Ok(AbortFenceOutcome::Superseded(other)) => {
                                CommitResolution::Superseded(other)
                            }
                            Err(err) => CommitResolution::NotCommitted {
                                reason: format!("{nack_err}; failed to persist durable abort fence: {err}"),
                                abort_fence_cas: None,
                            },
                        }
                    }
                    Ok(_) | Err(_) => {
                        let resolve_wait = handover_fsm
                            .remaining_cutover(Instant::now())
                            .clamp(Duration::from_millis(500), Duration::from_secs(5));
                        resolve_commit_outcome(
                            backend.home(),
                            warmed.handover_epoch,
                            &warmed.candidate_id,
                            warmed.predecessor_cas_version,
                            warmed.new_pid,
                            public,
                            &mut warmed.standby_child,
                            resolve_wait,
                        )
                        .await
                    }
                };

                match resolution {
                    CommitResolution::Committed {
                        receipt,
                        resolved_via_receipt,
                        readiness_error,
                    } => {
                        drop(listener.take());
                        drop(control.take());
                        if let Some(error) = readiness_error {
                            connections.abort_all();
                            let _ = handover_fsm.mark_degraded(error.clone());
                            let _ = handover::send_json_line(
                                &mut warmed.caller,
                                &json!({
                                    "ok": false,
                                    "state": handover_fsm.state().as_str(),
                                    "rolledBack": false,
                                    "restartRequired": true,
                                    "newPid": receipt.owner_pid,
                                    "handoverEpoch": receipt.owner_epoch,
                                    "candidateId": receipt.owner_candidate_id,
                                    "casVersion": receipt.cas_version,
                                    "error": error,
                                }),
                            ).await;
                            let _ = backend.shutdown().await;
                            return Ok(1);
                        }

                        let drain_timeout = handover_drain_timeout();
                        if let Err(err) =
                            handover_fsm.commit_handover(Instant::now(), drain_timeout, &receipt)
                        {
                            let _ = handover_fsm.mark_degraded(err.clone());
                            let _ = handover::send_json_line(
                                &mut warmed.caller,
                                &json!({
                                    "ok": false,
                                    "state": handover_fsm.state().as_str(),
                                    "rolledBack": false,
                                    "restartRequired": true,
                                    "activePid": std::process::id(),
                                    "handoverEpoch": warmed.handover_epoch,
                                    "candidateId": warmed.candidate_id,
                                    "predecessorCasVersion": warmed.predecessor_cas_version,
                                    "error": err,
                                }),
                            )
                            .await;
                            connections.abort_all();
                            let _ = backend.shutdown().await;
                            return Ok(1);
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
                                "handoverEpoch": receipt.handover_epoch,
                                "candidateId": receipt.candidate_id,
                                "predecessorCasVersion": receipt.predecessor_cas_version,
                                "casVersion": receipt.cas_version,
                                "resolvedViaCommitReceipt": resolved_via_receipt,
                                "warmUpMs": warmed.warm_up_ms,
                                "cutoverMs": cutover_ms,
                                "pluginsReady": warmed.plugins_ready,
                                "scmRightsUsed": use_scm_rights,
                            }),
                        )
                        .await;
                        // Handover committed: stop accepting new connections, drain in-flight
                        // client connections up to HANDOVER_DRAIN_TIMEOUT BEFORE shutting down
                        // the old backend process, then exit 0.
                        let _ = handover_fsm.begin_draining();
                        let drain_wait = handover_fsm.remaining_drain(Instant::now());
                        let _ = timeout(drain_wait, async {
                            while connections.join_next().await.is_some() {}
                        })
                        .await;
                        let _ = backend.shutdown().await;
                        return Ok(0);
                    }
                    CommitResolution::Superseded(other) => {
                        drop(listener.take());
                        drop(control.take());
                        connections.abort_all();
                        handover_fsm.advance_cas_version(other.cas_version);
                        let reason = format!(
                            "handover superseded by durable CAS record (casVersion {}, epoch {}, pid {})",
                            other.cas_version, other.handover_epoch, other.owner_pid
                        );
                        let _ = handover_fsm.mark_degraded(reason.clone());
                        let _ = handover::send_json_line(
                            &mut warmed.caller,
                            &json!({
                                "ok": false,
                                "state": handover_fsm.state().as_str(),
                                "rolledBack": false,
                                "restartRequired": true,
                                "activePid": other.owner_pid,
                                "handoverEpoch": other.handover_epoch,
                                "candidateId": other.candidate_id,
                                "casVersion": other.cas_version,
                                "error": reason,
                            }),
                        )
                        .await;
                        let _ = backend.shutdown().await;
                        return Ok(0);
                    }
                    CommitResolution::NotCommitted {
                        reason,
                        abort_fence_cas,
                    } => {
                        if let Some(cas) = abort_fence_cas {
                            handover_fsm.advance_cas_version(cas);
                            let _ = warmed.standby_child.kill().await;
                            let _ = warmed.standby_child.wait().await;
                        } else {
                            drop(listener.take());
                            drop(control.take());
                            connections.abort_all();
                        }
                        // Old backend already quiesced (relay/schedules/MCP/WS/TP3/owner.sock
                        // stopped), so never falsely claim rolledBack: true.
                        let _ = handover_fsm.mark_degraded(reason.clone());
                        let _ = handover::send_json_line(
                            &mut warmed.caller,
                            &json!({
                                "ok": false,
                                "state": handover_fsm.state().as_str(),
                                "rolledBack": false,
                                "restartRequired": true,
                                "activePid": std::process::id(),
                                "handoverEpoch": warmed.handover_epoch,
                                "candidateId": warmed.candidate_id,
                                "predecessorCasVersion": warmed.predecessor_cas_version,
                                "abortFenceCasVersion": abort_fence_cas,
                                "error": reason,
                            }),
                        )
                        .await;
                        if abort_fence_cas.is_none() {
                            let _ = backend.shutdown().await;
                            return Ok(1);
                        }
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
