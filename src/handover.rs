//! Warm-handover control plane, listener fd passing (Unix `SCM_RIGHTS`), and CLI client.

use serde_json::{Value, json};
use std::{
    collections::hash_map::RandomState,
    env,
    ffi::OsString,
    fs,
    hash::{BuildHasher, Hasher},
    io::{self, Write},
    net::SocketAddr,
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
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
const COMMIT_RECEIPT_FILE: &str = "handover-commit.json";
const COMMIT_LOCK_FILE: &str = "handover-commit.lock";

/// Deterministic handover lifecycle states (`updates.replacement` v1).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HandoverState {
    Idle,
    Warming,
    Ready,
    Quiescing,
    HandedOver,
    Draining,
    RolledBack,
    Degraded,
}

impl HandoverState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Warming => "warming",
            Self::Ready => "ready",
            Self::Quiescing => "quiescing",
            Self::HandedOver => "handed_over",
            Self::Draining => "draining",
            Self::RolledBack => "rolled_back",
            Self::Degraded => "degraded",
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

/// Durable status of a CAS-fenced handover ownership record.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReceiptStatus {
    /// Candidate won atomic CAS (`predecessor_cas_version -> predecessor_cas_version + 1`) and is
    /// executing backend activation. Blocks all other candidates and abort fences while active.
    Claiming,
    /// Durable owner-swap commit completed after backend activation succeeded.
    Committed,
    /// Durable abort fence written by predecessor (or failed claimer) invalidating this CAS.
    Aborted,
}

impl ReceiptStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Claiming => "claiming",
            Self::Committed => "committed",
            Self::Aborted => "aborted",
        }
    }

    fn from_str(s: &str) -> Option<Self> {
        match s {
            "claiming" => Some(Self::Claiming),
            "committed" => Some(Self::Committed),
            "aborted" => Some(Self::Aborted),
            _ => None,
        }
    }
}

/// Durable owner-swap CAS record persisted atomically under exclusive file lock,
/// fenced strictly by `(handover_epoch, candidate_id, predecessor_cas_version)`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CommitReceipt {
    pub cas_version: u64,
    pub status: ReceiptStatus,
    pub handover_epoch: u64,
    pub candidate_id: String,
    pub predecessor_cas_version: u64,
    pub owner_epoch: u64,
    pub owner_candidate_id: String,
    pub owner_pid: u32,
    pub listen: Option<String>,
    pub committed_at_ms: u64,
}

/// Result of an atomic CAS attempt by a replacement candidate to claim ownership before activation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CasClaimOutcome {
    /// Candidate won the CAS (`Claiming`); may finalize ownership.
    Claimed(CommitReceipt),
    /// CAS failed because `predecessor_cas_version` was already superseded (either by another
    /// candidate or by a predecessor's durable abort fence). Candidate MUST NOT activate.
    Conflict(Option<CommitReceipt>),
}

/// Result of an atomic CAS abort fence written by the old owner to resolve ambiguity
/// before any rollback or reactivation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AbortFenceOutcome {
    /// Durable abort fence won CAS (`predecessor_cas_version -> predecessor_cas_version + 1`),
    /// permanently invalidating any delayed candidate CAS for this attempt.
    AbortFenced(CommitReceipt),
    /// The expected candidate ALREADY committed (`Committed` with matching
    /// `expected_candidate_id` and `predecessor_cas_version`). Handover committed!
    AlreadyCommitted(CommitReceipt),
    /// The expected candidate has a durable abort fence.
    ClaimNotCommitted(CommitReceipt),
    /// Ownership moved past `predecessor_cas_version` via another candidate or newer fence.
    Superseded(CommitReceipt),
}

/// Result of inspecting the durable ownership record for `(expected_epoch, expected_candidate_id, predecessor_cas_version, expected_pid)`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CommitReceiptMatch {
    /// Durable `Committed` receipt proves `(expected_candidate_id, predecessor_cas_version, expected_pid)` owns the ledger.
    Matched(CommitReceipt),
    /// Candidate won CAS (`Claiming`) and may finalize ownership.
    Claiming(CommitReceipt),
    /// Durable `Aborted` fence invalidated this `(expected_candidate_id, predecessor_cas_version)` attempt.
    Aborted(CommitReceipt),
    /// Durable CAS advanced past `predecessor_cas_version` for another candidate/owner.
    Superseded(CommitReceipt),
    /// CAS is still at `predecessor_cas_version` (ambiguous until `cas_abort_fence` resolves it!).
    NotCommitted,
}

/// Single-owner deterministic FSM with monotonic deadlines and
/// `(handoverEpoch, expectedCandidateId, predecessorCasVersion)` fencing.
#[derive(Debug)]
pub struct HandoverFsm {
    state: HandoverState,
    seq: u64,
    epoch: u64,
    cas_version: u64,
    pending_epoch: Option<u64>,
    pending_candidate_id: Option<String>,
    pending_predecessor_cas: Option<u64>,
    capabilities: HandoverCapabilities,
    warmup_deadline: Option<Instant>,
    cutover_deadline: Option<Instant>,
    drain_deadline: Option<Instant>,
    last_error: Option<String>,
}

impl HandoverFsm {
    pub fn new(
        capabilities: HandoverCapabilities,
        initial_epoch: u64,
        initial_cas_version: u64,
    ) -> Self {
        Self {
            state: HandoverState::Idle,
            seq: 0,
            epoch: initial_epoch.max(1),
            cas_version: initial_cas_version,
            pending_epoch: None,
            pending_candidate_id: None,
            pending_predecessor_cas: None,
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

    pub fn epoch(&self) -> u64 {
        self.epoch
    }

    pub fn cas_version(&self) -> u64 {
        self.cas_version
    }

    pub fn advance_cas_version(&mut self, new_cas_version: u64) {
        if new_cas_version > self.cas_version {
            self.cas_version = new_cas_version;
        }
    }

    pub fn capabilities(&self) -> HandoverCapabilities {
        self.capabilities
    }

    #[cfg(test)]
    pub fn last_error(&self) -> Option<&str> {
        self.last_error.as_deref()
    }

    /// Transitions `Idle | RolledBack -> Warming` bound strictly to
    /// `(seq, target_epoch, expected_candidate_id, predecessor_cas_version)`.
    pub fn begin_warming(
        &mut self,
        now: Instant,
        warmup_timeout: Duration,
    ) -> Result<(u64, u64, String, u64), String> {
        match self.state {
            HandoverState::Idle | HandoverState::RolledBack => {
                self.seq += 1;
                self.epoch += 1;
                let candidate_id = random_token()[..32].to_owned();
                let predecessor_cas = self.cas_version;
                self.state = HandoverState::Warming;
                self.pending_epoch = Some(self.epoch);
                self.pending_candidate_id = Some(candidate_id.clone());
                self.pending_predecessor_cas = Some(predecessor_cas);
                self.warmup_deadline = Some(now + warmup_timeout);
                self.cutover_deadline = None;
                self.drain_deadline = None;
                self.last_error = None;
                Ok((self.seq, self.epoch, candidate_id, predecessor_cas))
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

    /// Transitions `Ready -> Quiescing` before old-daemon teardown begins.
    /// Once in `Quiescing`, pre-commit rollback is forbidden.
    pub fn begin_quiesce(&mut self, now: Instant) -> Result<(), String> {
        if self.state != HandoverState::Ready {
            return Err(format!(
                "invalid handover transition {} -> quiescing",
                self.state.as_str()
            ));
        }
        if let Some(deadline) = self.cutover_deadline
            && now > deadline
        {
            let msg = "replacement exceeded cutover deadline before quiesce".to_owned();
            let _ = self.rollback(msg.clone());
            return Err(msg);
        }
        self.state = HandoverState::Quiescing;
        Ok(())
    }

    /// Transitions `Quiescing -> HandedOver` strictly upon verifying a durable `Committed`
    /// CAS receipt fenced by `(handoverEpoch, expectedCandidateId, predecessorCasVersion)`.
    pub fn commit_handover(
        &mut self,
        now: Instant,
        drain_timeout: Duration,
        receipt: &CommitReceipt,
    ) -> Result<(), String> {
        if self.state != HandoverState::Quiescing {
            return Err(format!(
                "invalid handover transition {} -> handed_over",
                self.state.as_str()
            ));
        }
        if receipt.status != ReceiptStatus::Committed {
            return Err(format!(
                "cannot commit handover from non-committed receipt status {}",
                receipt.status.as_str()
            ));
        }
        let expected_epoch = self
            .pending_epoch
            .ok_or_else(|| "missing pending handover epoch".to_owned())?;
        let expected_candidate = self
            .pending_candidate_id
            .as_deref()
            .ok_or_else(|| "missing pending handover candidateId".to_owned())?;
        let expected_pred_cas = self
            .pending_predecessor_cas
            .ok_or_else(|| "missing pending predecessorCasVersion".to_owned())?;
        if receipt.handover_epoch != expected_epoch
            || !constant_time_eq(&receipt.candidate_id, expected_candidate)
            || receipt.predecessor_cas_version != expected_pred_cas
        {
            return Err(format!(
                "commit receipt fence mismatch: expected (epoch={}, candidate={}, predCas={}), got (epoch={}, candidate={}, predCas={})",
                expected_epoch,
                expected_candidate,
                expected_pred_cas,
                receipt.handover_epoch,
                receipt.candidate_id,
                receipt.predecessor_cas_version
            ));
        }
        self.cas_version = receipt.cas_version;
        self.state = HandoverState::HandedOver;
        self.drain_deadline = Some(now + drain_timeout);
        Ok(())
    }

    /// Transitions `Warming | Ready | Quiescing -> Degraded` when authority is lost/superseded,
    /// old-owner health fails, or post-quiesce activation fails without a durable committed receipt.
    /// Never reports clean rollback on a degraded daemon.
    pub fn mark_degraded(&mut self, reason: impl Into<String>) -> Result<(), String> {
        match self.state {
            HandoverState::Warming | HandoverState::Ready | HandoverState::Quiescing => {
                self.state = HandoverState::Degraded;
                self.warmup_deadline = None;
                self.cutover_deadline = None;
                self.last_error = Some(reason.into());
                Ok(())
            }
            other => Err(format!(
                "invalid handover transition {} -> degraded",
                other.as_str()
            )),
        }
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

    /// Transitions `Warming | Ready -> RolledBack`; strictly forbidden once quiesce has begun.
    pub fn rollback(&mut self, reason: impl Into<String>) -> Result<(), String> {
        match self.state {
            HandoverState::Warming | HandoverState::Ready => {
                self.state = HandoverState::RolledBack;
                self.pending_epoch = None;
                self.pending_candidate_id = None;
                self.pending_predecessor_cas = None;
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
    pub handover_epoch: u64,
    pub candidate_id: Option<String>,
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

pub fn commit_receipt_path(home: &Path) -> PathBuf {
    home.join(COMMIT_RECEIPT_FILE)
}

fn commit_lock_path(home: &Path) -> PathBuf {
    home.join(COMMIT_LOCK_FILE)
}

pub fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn with_commit_lock<T>(home: &Path, f: impl FnOnce() -> io::Result<T>) -> io::Result<T> {
    fs::create_dir_all(home)?;
    let lock_path = commit_lock_path(home);
    let file = fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)?;
    #[cfg(unix)]
    {
        let _ = fs::set_permissions(&lock_path, fs::Permissions::from_mode(0o600));
        rustix::fs::flock(&file, rustix::fs::FlockOperation::LockExclusive)
            .map_err(io::Error::from)?;
    }
    let result = f();
    #[cfg(unix)]
    {
        let _ = rustix::fs::flock(&file, rustix::fs::FlockOperation::Unlock);
    }
    result
}

/// Installs a durable owner for a cold start before spawning its backend.
pub fn initial_ownership_state(home: &Path, listen: Option<String>) -> io::Result<CommitReceipt> {
    with_commit_lock(home, || {
        let current = read_optional_commit_receipt(home)?;
        let control = read_record(home).ok();
        #[cfg(unix)]
        for pid in current.iter().map(|r| r.owner_pid).chain(control.iter().map(|r| r.pid)) {
            let pid = i32::try_from(pid)
                .ok()
                .and_then(rustix::process::Pid::from_raw)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "invalid gateway PID"))?;
            match rustix::process::test_kill_process(pid) {
                Err(rustix::io::Errno::SRCH) => {}
                Ok(()) | Err(rustix::io::Errno::PERM) => {
                    return Err(io::Error::new(io::ErrorKind::AlreadyExists, "a gateway still owns the ledger"));
                }
                Err(error) => return Err(error.into()),
            }
        }
        let receipt_epoch = current
            .as_ref()
            .map_or(0, |r| r.handover_epoch.max(r.owner_epoch));
        let control_epoch = control.as_ref().map_or(0, |r| r.handover_epoch);
        let epoch = next_version(receipt_epoch.max(control_epoch))?;
        let predecessor_cas_version = current.as_ref().map_or(0, |r| r.cas_version);
        let candidate_id = random_token();
        let receipt = CommitReceipt {
            cas_version: next_version(predecessor_cas_version)?,
            status: ReceiptStatus::Committed,
            handover_epoch: epoch,
            candidate_id: candidate_id.clone(),
            predecessor_cas_version,
            owner_epoch: epoch,
            owner_candidate_id: candidate_id,
            owner_pid: std::process::id(),
            listen,
            committed_at_ms: now_unix_ms(),
        };
        write_commit_receipt_unlocked(home, &receipt)?;
        Ok(receipt)
    })
}

fn next_version(version: u64) -> io::Result<u64> {
    version
        .checked_add(1)
        .ok_or_else(|| io::Error::other("handover version exhausted"))
}

fn write_commit_receipt_unlocked(home: &Path, receipt: &CommitReceipt) -> io::Result<()> {
    let path = commit_receipt_path(home);
    let body = serde_json::to_vec(&json!({
        "protocol": PROTOCOL_VERSION,
        "casVersion": receipt.cas_version,
        "status": receipt.status.as_str(),
        "handoverEpoch": receipt.handover_epoch,
        "candidateId": receipt.candidate_id,
        "predecessorCasVersion": receipt.predecessor_cas_version,
        "ownerEpoch": receipt.owner_epoch,
        "ownerCandidateId": receipt.owner_candidate_id,
        "ownerPid": receipt.owner_pid,
        "listen": receipt.listen,
        "committedAtMs": receipt.committed_at_ms,
    }))
    .map_err(io::Error::other)?;
    let tmp = home.join(format!(
        ".handover-commit.{}.{}.tmp",
        std::process::id(),
        receipt.cas_version
    ));
    {
        let mut file = fs::File::create(&tmp)?;
        file.write_all(&body)?;
        file.sync_all()?;
    }
    #[cfg(unix)]
    fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))?;
    fs::rename(&tmp, &path)?;
    sync_commit_directory(home)?;
    Ok(())
}

fn sync_commit_directory(home: &Path) -> io::Result<()> {
    #[cfg(unix)]
    fs::File::open(home)?.sync_all()?;
    Ok(())
}

fn read_optional_commit_receipt(home: &Path) -> io::Result<Option<CommitReceipt>> {
    match read_commit_receipt(home) {
        Ok(receipt) => {
            sync_commit_directory(home)?;
            Ok(Some(receipt))
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

/// Atomically claims ownership (`Claiming`) for `(expected_candidate_id, predecessor_cas_version)`
/// under exclusive lock BEFORE backend activation begins. Succeeds ONLY when the current durable
/// CAS version equals `predecessor_cas_version`. A losing candidate or a candidate invalidated
/// by a predecessor's durable abort fence receives `Conflict` and MUST NOT activate.
pub fn cas_claim_ownership(
    home: &Path,
    handover_epoch: u64,
    expected_candidate_id: &str,
    predecessor_cas_version: u64,
    owner_pid: u32,
    listen: Option<String>,
) -> io::Result<CasClaimOutcome> {
    with_commit_lock(home, || {
        let current = read_optional_commit_receipt(home)?;
        let current_cas = current.as_ref().map(|r| r.cas_version).unwrap_or(0);
        if current_cas != predecessor_cas_version {
            return Ok(CasClaimOutcome::Conflict(current));
        }
        let receipt = CommitReceipt {
            cas_version: next_version(predecessor_cas_version)?,
            status: ReceiptStatus::Claiming,
            handover_epoch,
            candidate_id: expected_candidate_id.to_owned(),
            predecessor_cas_version,
            owner_epoch: current.as_ref().map_or(0, |r| r.owner_epoch),
            owner_candidate_id: current
                .as_ref()
                .map_or_else(String::new, |r| r.owner_candidate_id.clone()),
            owner_pid,
            listen,
            committed_at_ms: now_unix_ms(),
        };
        write_commit_receipt_unlocked(home, &receipt)?;
        Ok(CasClaimOutcome::Claimed(receipt))
    })
}

/// Upgrades a candidate's own `Claiming` receipt to `Committed` before backend activation. Verifies the lock-held receipt still belongs to this exact claim.
pub fn finalize_commit_ownership(
    home: &Path,
    claimed: &CommitReceipt,
) -> io::Result<CommitReceipt> {
    with_commit_lock(home, || {
        let current = read_commit_receipt(home)?;
        if current.cas_version != claimed.cas_version
            || current.status != ReceiptStatus::Claiming
            || current.owner_pid != claimed.owner_pid
            || current.handover_epoch != claimed.handover_epoch
            || current.predecessor_cas_version != claimed.predecessor_cas_version
            || !constant_time_eq(&current.candidate_id, &claimed.candidate_id)
        {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "ownership claim was superseded before commit finalization",
            ));
        }
        let committed = CommitReceipt {
            status: ReceiptStatus::Committed,
            owner_epoch: current.handover_epoch,
            owner_candidate_id: current.candidate_id.clone(),
            committed_at_ms: now_unix_ms(),
            ..current
        };
        write_commit_receipt_unlocked(home, &committed)?;
        Ok(committed)
    })
}

/// Atomically resolves an ambiguous handover attempt under exclusive lock:
/// - If `expected_candidate_id` ALREADY committed from `predecessor_cas_version`, returns `AlreadyCommitted`.
/// - If `expected_candidate_id` claimed or aborted without committing, returns `ClaimNotCommitted`.
/// - If CAS moved past `predecessor_cas_version` for another candidate/owner, returns `Superseded`.
/// - If CAS is still at `predecessor_cas_version`, writes a durable `Aborted` fence advancing
///   CAS to `predecessor_cas_version + 1` so no delayed candidate can ever claim later!
pub fn cas_abort_fence(
    home: &Path,
    handover_epoch: u64,
    expected_candidate_id: &str,
    predecessor_cas_version: u64,
    old_owner_pid: u32,
    listen: Option<String>,
) -> io::Result<AbortFenceOutcome> {
    with_commit_lock(home, || {
        let current = read_optional_commit_receipt(home)?;
        let current_cas = current.as_ref().map(|r| r.cas_version).unwrap_or(0);
        if let Some(existing) = current.as_ref()
            && current_cas != predecessor_cas_version
        {
            if existing.handover_epoch == handover_epoch
                && existing.predecessor_cas_version == predecessor_cas_version
                && constant_time_eq(&existing.candidate_id, expected_candidate_id)
            {
                return match existing.status {
                    ReceiptStatus::Committed => {
                        Ok(AbortFenceOutcome::AlreadyCommitted(existing.clone()))
                    }
                    ReceiptStatus::Claiming => {
                        let aborted = CommitReceipt {
                            status: ReceiptStatus::Aborted,
                            owner_pid: old_owner_pid,
                            committed_at_ms: now_unix_ms(),
                            ..existing.clone()
                        };
                        write_commit_receipt_unlocked(home, &aborted)?;
                        Ok(AbortFenceOutcome::ClaimNotCommitted(aborted))
                    }
                    ReceiptStatus::Aborted => {
                        Ok(AbortFenceOutcome::ClaimNotCommitted(existing.clone()))
                    }
                };
            }
            return Ok(AbortFenceOutcome::Superseded(existing.clone()));
        }
        let fence = CommitReceipt {
            cas_version: next_version(predecessor_cas_version)?,
            status: ReceiptStatus::Aborted,
            handover_epoch,
            candidate_id: expected_candidate_id.to_owned(),
            predecessor_cas_version,
            owner_epoch: current.as_ref().map_or(0, |r| r.owner_epoch),
            owner_candidate_id: current
                .as_ref()
                .map_or_else(String::new, |r| r.owner_candidate_id.clone()),
            owner_pid: old_owner_pid,
            listen,
            committed_at_ms: now_unix_ms(),
        };
        write_commit_receipt_unlocked(home, &fence)?;
        Ok(AbortFenceOutcome::AbortFenced(fence))
    })
}

pub fn read_commit_receipt(home: &Path) -> io::Result<CommitReceipt> {
    let bytes = fs::read(commit_receipt_path(home))?;
    let val: Value = serde_json::from_slice(&bytes)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    let cas_version = val["casVersion"]
        .as_u64()
        .filter(|&v| v > 0)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing casVersion"))?;
    let status = val["status"]
        .as_str()
        .and_then(ReceiptStatus::from_str)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing receipt status"))?;
    let handover_epoch = val["handoverEpoch"]
        .as_u64()
        .filter(|&v| v > 0)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing handoverEpoch"))?;
    let candidate_id = val["candidateId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing candidateId"))?
        .to_owned();
    let predecessor_cas_version = val["predecessorCasVersion"]
        .as_u64()
        .filter(|version| version.checked_add(1) == Some(cas_version))
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "invalid predecessorCasVersion"))?;
    let owner_pid = val["ownerPid"]
        .as_u64()
        .and_then(|v| u32::try_from(v).ok())
        .filter(|&v| v > 0)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing ownerPid"))?;
    let listen = val["listen"].as_str().map(String::from);
    let committed_at_ms = val["committedAtMs"].as_u64().unwrap_or(0);
    let (owner_epoch, owner_candidate_id) = match (&val["ownerEpoch"], &val["ownerCandidateId"]) {
        (Value::Null, Value::Null) if status == ReceiptStatus::Committed => {
            (handover_epoch, candidate_id.clone())
        }
        (Value::Null, Value::Null) => (0, String::new()),
        (epoch, Value::String(candidate)) if epoch.as_u64().is_some() => {
            (epoch.as_u64().unwrap(), candidate.clone())
        }
        _ => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid durable owner",
            ));
        }
    };
    if status == ReceiptStatus::Committed
        && (owner_epoch != handover_epoch || owner_candidate_id != candidate_id)
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "committed owner tuple mismatch",
        ));
    }
    Ok(CommitReceipt {
        cas_version,
        status,
        handover_epoch,
        candidate_id,
        predecessor_cas_version,
        owner_epoch,
        owner_candidate_id,
        owner_pid,
        listen,
        committed_at_ms,
    })
}

/// Checks whether the durable ownership record matches
/// `(expected_epoch, expected_candidate_id, predecessor_cas_version, expected_pid)`.
/// Never resolves ambiguity by epoch number alone.
pub fn verify_commit_receipt(
    home: &Path,
    expected_epoch: u64,
    expected_candidate_id: &str,
    predecessor_cas_version: u64,
    expected_pid: u32,
) -> io::Result<CommitReceiptMatch> {
    with_commit_lock(home, || {
        let Some(receipt) = read_optional_commit_receipt(home)? else {
            return Ok(CommitReceiptMatch::NotCommitted);
        };
        if receipt.cas_version <= predecessor_cas_version {
            return Ok(CommitReceiptMatch::NotCommitted);
        }
        if Some(receipt.cas_version) == predecessor_cas_version.checked_add(1)
            && receipt.predecessor_cas_version == predecessor_cas_version
            && receipt.handover_epoch == expected_epoch
            && constant_time_eq(&receipt.candidate_id, expected_candidate_id)
        {
            return Ok(match receipt.status {
                ReceiptStatus::Committed if receipt.owner_pid == expected_pid => {
                    CommitReceiptMatch::Matched(receipt)
                }
                ReceiptStatus::Claiming if receipt.owner_pid == expected_pid => {
                    CommitReceiptMatch::Claiming(receipt)
                }
                ReceiptStatus::Aborted => CommitReceiptMatch::Aborted(receipt),
                _ => CommitReceiptMatch::Superseded(receipt),
            });
        }
        Ok(CommitReceiptMatch::Superseded(receipt))
    })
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
        "handoverEpoch": record.handover_epoch,
        "candidateId": record.candidate_id,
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
    let handover_epoch = val["handoverEpoch"].as_u64().unwrap_or(0);
    let candidate_id = val["candidateId"].as_str().map(String::from);
    Ok(HandoverRecord {
        pid,
        endpoint,
        token,
        listen,
        handover_epoch,
        candidate_id,
    })
}

/// Probes a live gateway's control server with `op: "ping"` to confirm liveness and epoch.
pub async fn ping_control(record: &HandoverRecord, wait: Duration) -> io::Result<Value> {
    let req = json!({
        "op": "ping",
        "token": record.token,
    });
    #[cfg(unix)]
    {
        let mut stream = timeout(wait, UnixStream::connect(&record.endpoint))
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "control ping connect timed out"))??;
        send_json_line(&mut stream, &req).await?;
        timeout(wait, read_json_line(&mut stream))
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "control ping timed out"))?
    }
    #[cfg(not(unix))]
    {
        let mut stream = timeout(wait, ControlStream::connect(&record.endpoint))
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "control ping connect timed out"))??;
        send_json_line(&mut stream, &req).await?;
        timeout(wait, read_json_line(&mut stream))
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "control ping timed out"))?
    }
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
    pub fn bind(
        home: &Path,
        public: Option<SocketAddr>,
        handover_epoch: u64,
        candidate_id: Option<String>,
    ) -> io::Result<Self> {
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
            handover_epoch,
            candidate_id,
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
                    "Usage: hexu-server daemon handover [options]\n\nPerform a warm handover to a fresh hexu-server (transfers the listening socket and signals established WS/TP3 sessions to reconnect via 1012 + daemon_handover).\n\nOptions:\n  --home <path>       Daemon home (PASEO_HOME or ~/.paseo)\n  --binary <path>     Replacement hexu-server executable (defaults to current)\n  --timeout <secs>    Warm-up deadline in seconds (default: 120)\n  --json              Emit structured JSON output\n  -h, --help          Show this help"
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
    fn fsm_enforces_deterministic_lifecycle_fenced_receipt_and_pre_vs_post_quiesce_rollback() {
        let caps = HandoverCapabilities {
            scm_rights: true,
            single_shot_ready: true,
        };
        let mut fsm = HandoverFsm::new(caps, 1, 7);
        assert_eq!(fsm.state(), HandoverState::Idle);
        assert_eq!(fsm.epoch(), 1);
        assert_eq!(fsm.cas_version(), 7);

        let dummy_receipt = CommitReceipt {
            cas_version: 8,
            status: ReceiptStatus::Committed,
            handover_epoch: 1,
            candidate_id: "dummy".into(),
            predecessor_cas_version: 7,
            owner_epoch: 0,
            owner_candidate_id: String::new(),
            owner_pid: 99,
            listen: None,
            committed_at_ms: 0,
        };

        // Illegal transitions from Idle are rejected.
        assert!(
            fsm.mark_ready(Instant::now(), Duration::from_secs(5))
                .is_err()
        );
        assert!(fsm.begin_quiesce(Instant::now()).is_err());
        assert!(
            fsm.commit_handover(Instant::now(), Duration::from_secs(1), &dummy_receipt)
                .is_err()
        );
        assert!(fsm.begin_draining().is_err());
        assert!(fsm.rollback("nope").is_err());
        assert!(fsm.mark_degraded("nope").is_err());

        let t0 = Instant::now();
        let (seq1, ep1, _cand1, pred1) = fsm.begin_warming(t0, Duration::from_secs(30)).unwrap();
        assert_eq!(seq1, 1);
        assert_eq!(ep1, 2);
        assert_eq!(pred1, 7);
        assert_eq!(fsm.state(), HandoverState::Warming);
        assert!(fsm.begin_warming(t0, Duration::from_secs(30)).is_err());

        let expired = t0 + Duration::from_secs(31);
        assert!(fsm.mark_ready(expired, Duration::from_secs(15)).is_err());
        assert_eq!(fsm.state(), HandoverState::RolledBack);
        assert!(fsm.last_error().is_some());

        let t1 = Instant::now();
        let (seq2, ep2, _cand2, pred2) = fsm.begin_warming(t1, Duration::from_secs(30)).unwrap();
        assert_eq!(seq2, 2);
        assert_eq!(ep2, 3);
        assert_eq!(pred2, 7);
        fsm.mark_ready(t1 + Duration::from_secs(2), Duration::from_secs(15))
            .unwrap();
        assert_eq!(fsm.state(), HandoverState::Ready);

        fsm.rollback("pre-quiesce abort").unwrap();
        assert_eq!(fsm.state(), HandoverState::RolledBack);

        // Once Quiescing begins, rollback is forbidden and commit requires a matching
        // Committed receipt fenced by (handoverEpoch, expectedCandidateId, predecessorCasVersion).
        let t2 = Instant::now();
        let (seq3, ep3, cand3, pred3) = fsm.begin_warming(t2, Duration::from_secs(30)).unwrap();
        assert_eq!(seq3, 3);
        assert_eq!(ep3, 4);
        assert_eq!(pred3, 7);
        fsm.mark_ready(t2 + Duration::from_millis(50), Duration::from_secs(15))
            .unwrap();
        fsm.begin_quiesce(t2 + Duration::from_millis(60)).unwrap();
        assert_eq!(fsm.state(), HandoverState::Quiescing);
        assert!(fsm.rollback("post-quiesce rollback forbidden").is_err());

        // Aborted fence receipt or mismatched candidate/predecessorCas is rejected.
        let aborted_receipt = CommitReceipt {
            cas_version: 8,
            status: ReceiptStatus::Aborted,
            handover_epoch: ep3,
            candidate_id: cand3.clone(),
            predecessor_cas_version: pred3,
            owner_epoch: 0,
            owner_candidate_id: String::new(),
            owner_pid: 4242,
            listen: None,
            committed_at_ms: 1,
        };
        assert!(
            fsm.commit_handover(
                t2 + Duration::from_millis(65),
                Duration::from_secs(1),
                &aborted_receipt
            )
            .is_err()
        );
        let wrong_pred_receipt = CommitReceipt {
            cas_version: 8,
            status: ReceiptStatus::Committed,
            handover_epoch: ep3,
            candidate_id: cand3.clone(),
            predecessor_cas_version: pred3 + 1,
            owner_epoch: 0,
            owner_candidate_id: String::new(),
            owner_pid: 4242,
            listen: None,
            committed_at_ms: 1,
        };
        assert!(
            fsm.commit_handover(
                t2 + Duration::from_millis(70),
                Duration::from_secs(1),
                &wrong_pred_receipt
            )
            .is_err()
        );

        let good_receipt = CommitReceipt {
            cas_version: 8,
            status: ReceiptStatus::Committed,
            handover_epoch: ep3,
            candidate_id: cand3,
            predecessor_cas_version: pred3,
            owner_epoch: 0,
            owner_candidate_id: String::new(),
            owner_pid: 4242,
            listen: None,
            committed_at_ms: 1,
        };
        fsm.commit_handover(
            t2 + Duration::from_millis(80),
            Duration::from_secs(1),
            &good_receipt,
        )
        .unwrap();
        assert_eq!(fsm.state(), HandoverState::HandedOver);
        assert_eq!(fsm.cas_version(), 8);
        assert!(fsm.rollback("too late").is_err());
        fsm.begin_draining().unwrap();
        assert_eq!(fsm.state(), HandoverState::Draining);

        let mut fsm_deg = HandoverFsm::new(caps, 10, 10);
        let t3 = Instant::now();
        let _ = fsm_deg.begin_warming(t3, Duration::from_secs(30)).unwrap();
        fsm_deg.mark_ready(t3, Duration::from_secs(15)).unwrap();
        fsm_deg.begin_quiesce(t3).unwrap();
        fsm_deg.mark_degraded("quiesce failed").unwrap();
        assert_eq!(fsm_deg.state(), HandoverState::Degraded);
        assert!(fsm_deg.begin_warming(t3, Duration::from_secs(30)).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn cold_start_cannot_replace_a_live_owner() {
        let dir = tempfile::tempdir().unwrap();
        let old = initial_ownership_state(dir.path(), None).unwrap();
        let error = initial_ownership_state(dir.path(), None).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(read_commit_receipt(dir.path()).unwrap(), old);
    }

    #[test]
    fn unreadable_receipt_is_never_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let file = commit_receipt_path(dir.path());
        for corrupt in [true, false] {
            if corrupt {
                fs::write(&file, b"broken JSON").unwrap();
            } else {
                fs::remove_file(&file).unwrap();
                fs::create_dir(&file).unwrap();
            }
            assert!(initial_ownership_state(dir.path(), None).is_err());
            assert!(cas_claim_ownership(dir.path(), 2, "new", 0, 101, None).is_err());
            assert!(cas_abort_fence(dir.path(), 2, "new", 0, 100, None).is_err());
            assert!(verify_commit_receipt(dir.path(), 2, "new", 0, 101).is_err());
            if corrupt {
                assert_eq!(fs::read(&file).unwrap(), b"broken JSON");
            } else {
                assert!(file.is_dir());
            }
        }
    }

    #[test]
    fn timeout_invalidates_claim_without_changing_authoritative_owner() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let old = initial_ownership_state(home, None).unwrap();
        assert_ne!(old.cas_version, 0);
        let epoch = old.owner_epoch + 1;
        let CasClaimOutcome::Claimed(claim) =
            cas_claim_ownership(home, epoch, "candidate", old.cas_version, 101, None).unwrap()
        else {
            panic!("candidate should claim");
        };
        let AbortFenceOutcome::ClaimNotCommitted(abort) = cas_abort_fence(
            home,
            epoch,
            "candidate",
            old.cas_version,
            old.owner_pid,
            None,
        )
        .unwrap() else {
            panic!("timeout must fence the exact claim");
        };
        assert_eq!(abort.status, ReceiptStatus::Aborted);
        assert_eq!(abort.owner_epoch, old.owner_epoch);
        assert_eq!(abort.owner_candidate_id, old.owner_candidate_id);
        assert!(finalize_commit_ownership(home, &claim).is_err());
        assert_eq!(
            verify_commit_receipt(home, epoch, "candidate", old.cas_version, 101).unwrap(),
            CommitReceiptMatch::Aborted(abort)
        );
    }

    #[test]
    fn cas_claim_prevents_dual_candidate_same_epoch_and_abort_fence_blocks_delayed_candidate() {
        let dir = tempfile::tempdir().unwrap();
        // Scenario 1: Two candidates race targeting epoch 8 from predecessor_cas_version 0.
        let win_claim = cas_claim_ownership(dir.path(), 8, "cand-winner", 0, 101, None).unwrap();
        let claimed_receipt = match win_claim {
            CasClaimOutcome::Claimed(r) => r,
            other => panic!("expected Claimed, got {other:?}"),
        };
        assert_eq!(claimed_receipt.cas_version, 1);
        assert_eq!(claimed_receipt.status, ReceiptStatus::Claiming);

        // Second candidate targeting same epoch 8 from predecessor_cas_version 0 MUST fail CAS!
        let lose = cas_claim_ownership(dir.path(), 8, "cand-loser", 0, 102, None).unwrap();
        assert!(
            matches!(lose, CasClaimOutcome::Conflict(Some(ref r)) if r.candidate_id == "cand-winner")
        );

        // While winner is still Claiming, verify_commit_receipt reports Claiming (NOT Matched).
        assert_eq!(
            verify_commit_receipt(dir.path(), 8, "cand-winner", 0, 101).unwrap(),
            CommitReceiptMatch::Claiming(claimed_receipt.clone())
        );

        // Winner finalizes commit before activating the backend.
        let winner_receipt = finalize_commit_ownership(dir.path(), &claimed_receipt).unwrap();
        assert_eq!(winner_receipt.status, ReceiptStatus::Committed);

        // Verify loser cannot treat epoch 8 receipt as its own commit.
        assert_eq!(
            verify_commit_receipt(dir.path(), 8, "cand-loser", 0, 102).unwrap(),
            CommitReceiptMatch::Superseded(winner_receipt.clone())
        );
        assert_eq!(
            verify_commit_receipt(dir.path(), 8, "cand-winner", 0, 101).unwrap(),
            CommitReceiptMatch::Matched(winner_receipt.clone())
        );

        // Scenario 2: Old owner writes durable abort fence for attempt from cas_version 1 -> 2.
        let fence = cas_abort_fence(dir.path(), 9, "cand-delayed", 1, 101, None).unwrap();
        let fence_receipt = match fence {
            AbortFenceOutcome::AbortFenced(r) => r,
            other => panic!("expected AbortFenced, got {other:?}"),
        };
        assert_eq!(fence_receipt.cas_version, 2);
        assert_eq!(fence_receipt.status, ReceiptStatus::Aborted);

        // Delayed candidate carrying predecessor_cas_version=1 MUST be rejected by CAS!
        let delayed = cas_claim_ownership(dir.path(), 9, "cand-delayed", 1, 103, None).unwrap();
        assert!(
            matches!(delayed, CasClaimOutcome::Conflict(Some(ref r)) if r.status == ReceiptStatus::Aborted)
        );
        assert_eq!(
            verify_commit_receipt(dir.path(), 9, "cand-delayed", 1, 103).unwrap(),
            CommitReceiptMatch::Aborted(fence_receipt)
        );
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
