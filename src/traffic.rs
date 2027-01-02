//! Pure Slice 0 traffic policy classifier, atomic gateway metrics, and Slice 0 -> Slice 1+
//! contract invariants.
//!
//! Architectural invariants enforced here:
//! - Gateway TCP/WS/E2EE streams remain 100% opaque (never splice compressed or E2EE streams).
//! - No routing or inspection before authenticated `hello` completion.
//! - Route ownership (`RouteOwner`), passive observation (`observe`), and causal barrier gating
//!   (`BarrierOutcome`) are strictly orthogonal: self-traffic sets `observe = false` without
//!   conflating with `ForwardOpaque`, and a `RustCore` route whose barrier is `Wait` or `Reject`
//!   never falls through to `JsPaseo`.
//! - Strictly monotonic non-reused session epochs (never wall-clock `epoch_ms` fallback).
//! - Static ceilings are ceilings only (never freeze or bypass live revocations).
//! - Bounded drop-counted observer telemetry never stalls control or cancel traffic.
//! - Drain ownership stays strictly in `handover.rs`; this module defines no second drain FSM.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};

/// Default upper bound on queued telemetry records in the bounded observer.
pub const MAX_OBSERVER_CAPACITY: usize = 1024;

const INSPECTOR_SELF_TRAFFIC_PREFIX: &str = "gateway.traffic.";

/// Execution owner of a classified logical route.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteOwner {
    JsPaseo,
    RustCore,
}

impl RouteOwner {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::JsPaseo => "JsPaseo",
            Self::RustCore => "RustCore",
        }
    }
}

/// Causal barrier evaluation outcome before executing a route on its designated owner.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BarrierOutcome {
    Proceed,
    Wait,
    Reject,
}

impl BarrierOutcome {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Proceed => "Proceed",
            Self::Wait => "Wait",
            Self::Reject => "Reject",
        }
    }
}

/// Canonical gateway traffic disposition across Slice 0 and future Slices 1+.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteDisposition {
    ForwardOpaque,
    InspectAndForward,
    HandleInRust,
}

impl RouteDisposition {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ForwardOpaque => "ForwardOpaque",
            Self::InspectAndForward => "InspectAndForward",
            Self::HandleInRust => "HandleInRust",
        }
    }
}

/// Structured route decision keeping ownership, observation, and causal barrier orthogonal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct RouteDecision {
    pub owner: RouteOwner,
    pub observe: bool,
    pub barrier: BarrierOutcome,
    pub disposition: RouteDisposition,
}

/// Encoding layer of a stream or message presented to the traffic classifier.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum StreamEncoding {
    /// Raw TCP/WS stream at the gateway process boundary (must stay opaque).
    OpaqueTransport,
    /// Compressed WS/TP3 stream with independently negotiated codec state (zstd/deflate/lz4).
    Compressed,
    /// End-to-end encrypted relay stream.
    EndToEndEncrypted,
    /// Post-hello, post-auth, post-codec decoded logical message at the endpoint dispatcher.
    DecodedLogical,
}

/// Connection handshake phase.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum HandshakePhase {
    PreHello,
    Authenticated,
}

/// Traffic direction relative to the gateway/daemon boundary.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Direction {
    Inbound,
    Outbound,
}

/// Typed outbound logical frame classification relative to the in-flight request ledger.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum OutboundFrameKind {
    Push,
    Chunk,
    Terminal,
    StaleReply,
}

/// Fail-closed policy errors enforcing Slice 0 -> Slice 1+ invariants.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TrafficPolicyError {
    PreHelloRoutingRejected,
    OpaqueOrEncodedStreamSplicingForbidden,
    InvalidSessionEpoch,
    DuplicateRequestReservation,
    CausalBarrierBlocked(BarrierOutcome),
    LiveAuthorizationDenied,
}

/// Strictly monotonic, non-reused session incarnation epoch (always >= 1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct SessionEpoch(u64);

impl SessionEpoch {
    pub const fn new(raw: u64) -> Result<Self, TrafficPolicyError> {
        if raw == 0 {
            Err(TrafficPolicyError::InvalidSessionEpoch)
        } else {
            Ok(Self(raw))
        }
    }

    pub const fn get(self) -> u64 {
        self.0
    }
}

/// Lock-free monotonic allocator for session/incarnation epochs (never uses wall-clock time).
#[derive(Debug)]
pub struct SessionEpochAllocator {
    next: AtomicU64,
}

impl Default for SessionEpochAllocator {
    fn default() -> Self {
        Self::new()
    }
}

impl SessionEpochAllocator {
    pub const fn new() -> Self {
        Self {
            next: AtomicU64::new(1),
        }
    }

    pub fn allocate(&self) -> Result<SessionEpoch, TrafficPolicyError> {
        let current = self.next.fetch_add(1, Ordering::Relaxed);
        if current == 0 || current == u64::MAX {
            return Err(TrafficPolicyError::InvalidSessionEpoch);
        }
        SessionEpoch::new(current)
    }
}

/// Zero-allocation borrowed view of a route classification request.
#[derive(Debug, Clone, Copy)]
pub struct RouteContext<'a> {
    pub encoding: StreamEncoding,
    pub phase: HandshakePhase,
    pub session_epoch: Option<SessionEpoch>,
    pub direction: Direction,
    pub method: &'a str,
}

/// Returns true for inspector stats/recent self-traffic RPCs that must not trigger observation loops.
#[inline]
pub fn is_inspector_self_traffic(method: &str) -> bool {
    matches!(
        method,
        "gateway.traffic.stats"
            | "gateway.traffic.stats.request"
            | "gateway.traffic.stats.response"
            | "gateway.traffic.recent"
            | "gateway.traffic.recent.request"
            | "gateway.traffic.recent.response"
    ) || method.starts_with(INSPECTOR_SELF_TRAFFIC_PREFIX)
}

/// Pure, zero-allocation Slice 0 route classifier.
///
/// - Any non-decoded transport stream (`OpaqueTransport`, `Compressed`, `EndToEndEncrypted`) stays
///   strictly `ForwardOpaque` with `JsPaseo` ownership (zero frame splicing).
/// - Pre-hello logical routing is rejected fail-closed (`PreHelloRoutingRejected`).
/// - Authenticated decoded logical messages default to `JsPaseo` + `InspectAndForward` (zero
///   migrated routes in Slice 0), with `observe = false` for inspector self-traffic so observation
///   suppression never alters route ownership or conflates with `ForwardOpaque`.
#[inline]
pub fn classify_route(ctx: &RouteContext<'_>) -> Result<RouteDecision, TrafficPolicyError> {
    match ctx.encoding {
        StreamEncoding::OpaqueTransport
        | StreamEncoding::Compressed
        | StreamEncoding::EndToEndEncrypted => Ok(RouteDecision {
            owner: RouteOwner::JsPaseo,
            observe: false,
            barrier: BarrierOutcome::Proceed,
            disposition: RouteDisposition::ForwardOpaque,
        }),
        StreamEncoding::DecodedLogical => {
            if ctx.phase != HandshakePhase::Authenticated {
                return Err(TrafficPolicyError::PreHelloRoutingRejected);
            }
            let Some(epoch) = ctx.session_epoch else {
                return Err(TrafficPolicyError::InvalidSessionEpoch);
            };
            if epoch.get() == 0 {
                return Err(TrafficPolicyError::InvalidSessionEpoch);
            }
            Ok(RouteDecision {
                owner: RouteOwner::JsPaseo,
                observe: !is_inspector_self_traffic(ctx.method),
                barrier: BarrierOutcome::Proceed,
                disposition: RouteDisposition::InspectAndForward,
            })
        }
    }
}

/// Guard rejecting any attempt to inspect or handle non-decoded streams mid-flight.
#[inline]
pub const fn assert_no_stream_splicing(
    encoding: StreamEncoding,
    requested: RouteDisposition,
) -> Result<(), TrafficPolicyError> {
    match (encoding, requested) {
        (StreamEncoding::DecodedLogical, _) => Ok(()),
        (_, RouteDisposition::ForwardOpaque) => Ok(()),
        (_, RouteDisposition::InspectAndForward | RouteDisposition::HandleInRust) => {
            Err(TrafficPolicyError::OpaqueOrEncodedStreamSplicingForbidden)
        }
    }
}

/// Enforces causal barrier and live authorization before executing a route decision.
///
/// Guarantees a `RustCore` route whose causal barrier returns `Wait` or `Reject` NEVER falls
/// through to `JsPaseo`.
#[inline]
pub const fn validate_route_execution(
    decision: RouteDecision,
    live_authorized: bool,
) -> Result<RouteOwner, TrafficPolicyError> {
    if !live_authorized {
        return Err(TrafficPolicyError::LiveAuthorizationDenied);
    }
    match decision.barrier {
        BarrierOutcome::Proceed => Ok(decision.owner),
        blocked @ (BarrierOutcome::Wait | BarrierOutcome::Reject) => {
            Err(TrafficPolicyError::CausalBarrierBlocked(blocked))
        }
    }
}

/// Static permission ceiling check: ceilings restrict upper bounds only and never bypass or
/// freeze live permission revocations.
#[inline]
pub const fn live_permission_allowed(live_granted: bool, ceiling_allows: bool) -> bool {
    live_granted && ceiling_allows
}

/// Classifies an outbound logical frame against the in-flight request ledger.
///
/// - No `request_id`: `Push`.
/// - `request_id` not present in the in-flight ledger: `StaleReply` (never `Push`).
/// - In-flight intermediate chunk: `Chunk` (never evicts the in-flight ledger entry).
/// - In-flight terminal reply: `Terminal`.
#[inline]
pub const fn classify_outbound_frame(
    has_request_id: bool,
    in_flight: bool,
    is_intermediate_chunk: bool,
) -> OutboundFrameKind {
    if !has_request_id {
        OutboundFrameKind::Push
    } else if !in_flight {
        OutboundFrameKind::StaleReply
    } else if is_intermediate_chunk {
        OutboundFrameKind::Chunk
    } else {
        OutboundFrameKind::Terminal
    }
}

/// Zero-allocation atomic gateway connection and byte counters.
///
/// Used directly on `gateway.rs` opaque TCP forwarding without touching or inspecting wire frames.
#[derive(Debug, Default)]
pub struct TrafficMetrics {
    connections_total: AtomicU64,
    connections_active: AtomicU64,
    connections_failed: AtomicU64,
    bytes_client_to_upstream: AtomicU64,
    bytes_upstream_to_client: AtomicU64,
    observer_dropped: AtomicU64,
}

/// Snapshot of atomic `TrafficMetrics` counters.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TrafficMetricsSnapshot {
    pub connections_total: u64,
    pub connections_active: u64,
    pub connections_failed: u64,
    pub bytes_client_to_upstream: u64,
    pub bytes_upstream_to_client: u64,
    pub observer_dropped: u64,
}

/// RAII guard tracking an active gateway connection so `connections_active` always decrements.
pub struct ConnectionGuard<'a> {
    metrics: &'a TrafficMetrics,
}

impl Drop for ConnectionGuard<'_> {
    fn drop(&mut self) {
        self.metrics
            .connections_active
            .fetch_sub(1, Ordering::Relaxed);
    }
}

impl TrafficMetrics {
    pub const fn new() -> Self {
        Self {
            connections_total: AtomicU64::new(0),
            connections_active: AtomicU64::new(0),
            connections_failed: AtomicU64::new(0),
            bytes_client_to_upstream: AtomicU64::new(0),
            bytes_upstream_to_client: AtomicU64::new(0),
            observer_dropped: AtomicU64::new(0),
        }
    }

    #[inline]
    pub fn track_connection(&self) -> ConnectionGuard<'_> {
        self.connections_total.fetch_add(1, Ordering::Relaxed);
        self.connections_active.fetch_add(1, Ordering::Relaxed);
        ConnectionGuard { metrics: self }
    }

    #[inline]
    pub fn record_connection_failure(&self) {
        self.connections_failed.fetch_add(1, Ordering::Relaxed);
    }

    #[inline]
    pub fn record_bytes(&self, direction: Direction, bytes: u64) {
        match direction {
            Direction::Inbound => {
                self.bytes_client_to_upstream
                    .fetch_add(bytes, Ordering::Relaxed);
            }
            Direction::Outbound => {
                self.bytes_upstream_to_client
                    .fetch_add(bytes, Ordering::Relaxed);
            }
        }
    }

    #[inline]
    pub fn record_bidirectional_bytes(&self, client_to_upstream: u64, upstream_to_client: u64) {
        if client_to_upstream > 0 {
            self.bytes_client_to_upstream
                .fetch_add(client_to_upstream, Ordering::Relaxed);
        }
        if upstream_to_client > 0 {
            self.bytes_upstream_to_client
                .fetch_add(upstream_to_client, Ordering::Relaxed);
        }
    }

    #[inline]
    pub fn record_observer_drop(&self) {
        self.observer_dropped.fetch_add(1, Ordering::Relaxed);
    }

    pub fn snapshot(&self) -> TrafficMetricsSnapshot {
        TrafficMetricsSnapshot {
            connections_total: self.connections_total.load(Ordering::Relaxed),
            connections_active: self.connections_active.load(Ordering::Relaxed),
            connections_failed: self.connections_failed.load(Ordering::Relaxed),
            bytes_client_to_upstream: self.bytes_client_to_upstream.load(Ordering::Relaxed),
            bytes_upstream_to_client: self.bytes_upstream_to_client.load(Ordering::Relaxed),
            observer_dropped: self.observer_dropped.load(Ordering::Relaxed),
        }
    }
}

/// Bounded drop-counted telemetry observer queue (`max 1024` by default).
///
/// Never blocks, never allocates beyond its fixed capacity, and never stalls control/cancel paths.
#[derive(Debug)]
pub struct BoundedObserver<T> {
    capacity: usize,
    queue: VecDeque<T>,
    dropped_count: AtomicU64,
}

impl<T> BoundedObserver<T> {
    pub fn new(capacity: usize) -> Self {
        let clamped = capacity.clamp(1, MAX_OBSERVER_CAPACITY);
        Self {
            capacity: clamped,
            queue: VecDeque::with_capacity(clamped),
            dropped_count: AtomicU64::new(0),
        }
    }

    pub fn with_default_capacity() -> Self {
        Self::new(MAX_OBSERVER_CAPACITY)
    }

    /// Attempts to enqueue a metadata telemetry item. Drops and counts when full.
    pub fn try_push(&mut self, item: T) -> bool {
        if self.queue.len() >= self.capacity {
            self.dropped_count.fetch_add(1, Ordering::Relaxed);
            return false;
        }
        self.queue.push_back(item);
        true
    }

    pub fn pop(&mut self) -> Option<T> {
        self.queue.pop_front()
    }

    pub fn len(&self) -> usize {
        self.queue.len()
    }

    pub fn is_empty(&self) -> bool {
        self.queue.is_empty()
    }

    pub const fn capacity(&self) -> usize {
        self.capacity
    }

    pub fn dropped_count(&self) -> u64 {
        self.dropped_count.load(Ordering::Relaxed)
    }
}

/// Reservation key `(session_epoch, direction, request_id)` for single-owner request isolation.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RequestReservationKey {
    pub session_epoch: SessionEpoch,
    pub direction: Direction,
    pub request_id: String,
}

/// Unique handle for a single reserved in-flight attempt so duplicates cannot evict genuine entries.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ReservationToken(u64);

#[derive(Debug, Clone, Copy)]
struct InFlightEntry {
    token: ReservationToken,
    owner: RouteOwner,
    chunks_seen: u64,
}

/// Single-owner in-flight request ledger enforcing duplicate-ID isolation and chunk non-eviction.
#[derive(Debug, Default)]
pub struct InFlightLedger {
    next_token: u64,
    entries: HashMap<RequestReservationKey, InFlightEntry>,
}

impl InFlightLedger {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reserve(
        &mut self,
        key: RequestReservationKey,
        owner: RouteOwner,
    ) -> Result<ReservationToken, TrafficPolicyError> {
        if self.entries.contains_key(&key) {
            return Err(TrafficPolicyError::DuplicateRequestReservation);
        }
        self.next_token = self.next_token.wrapping_add(1).max(1);
        let token = ReservationToken(self.next_token);
        self.entries.insert(
            key,
            InFlightEntry {
                token,
                owner,
                chunks_seen: 0,
            },
        );
        Ok(token)
    }

    /// Observes an outbound frame for `(session_epoch, request_id)` without removing on chunks.
    pub fn observe_outbound(
        &mut self,
        session_epoch: SessionEpoch,
        request_id: Option<&str>,
        is_intermediate_chunk: bool,
    ) -> OutboundFrameKind {
        let Some(request_id) = request_id else {
            return OutboundFrameKind::Push;
        };
        let key = RequestReservationKey {
            session_epoch,
            direction: Direction::Inbound,
            request_id: request_id.to_owned(),
        };
        let Some(entry) = self.entries.get_mut(&key) else {
            return OutboundFrameKind::StaleReply;
        };
        if is_intermediate_chunk {
            entry.chunks_seen += 1;
            OutboundFrameKind::Chunk
        } else {
            OutboundFrameKind::Terminal
        }
    }

    /// Releases an in-flight reservation strictly if the caller holds the owning token.
    pub fn release(&mut self, key: &RequestReservationKey, token: ReservationToken) -> bool {
        match self.entries.get(key) {
            Some(entry) if entry.token == token => {
                self.entries.remove(key);
                true
            }
            _ => false,
        }
    }

    pub fn owner_of(&self, key: &RequestReservationKey) -> Option<RouteOwner> {
        self.entries.get(key).map(|entry| entry.owner)
    }

    pub fn chunk_count(&self, key: &RequestReservationKey) -> Option<u64> {
        self.entries.get(key).map(|entry| entry.chunks_seen)
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn never_splices_opaque_compressed_or_e2ee_streams() {
        for encoding in [
            StreamEncoding::OpaqueTransport,
            StreamEncoding::Compressed,
            StreamEncoding::EndToEndEncrypted,
        ] {
            let decision = classify_route(&RouteContext {
                encoding,
                phase: HandshakePhase::Authenticated,
                session_epoch: Some(SessionEpoch::new(1).unwrap()),
                direction: Direction::Inbound,
                method: "fetch_workspaces_request",
            })
            .unwrap();
            assert_eq!(decision.disposition, RouteDisposition::ForwardOpaque);
            assert_eq!(decision.owner, RouteOwner::JsPaseo);
            assert!(!decision.observe);

            assert_eq!(
                assert_no_stream_splicing(encoding, RouteDisposition::ForwardOpaque),
                Ok(())
            );
            assert_eq!(
                assert_no_stream_splicing(encoding, RouteDisposition::InspectAndForward),
                Err(TrafficPolicyError::OpaqueOrEncodedStreamSplicingForbidden)
            );
            assert_eq!(
                assert_no_stream_splicing(encoding, RouteDisposition::HandleInRust),
                Err(TrafficPolicyError::OpaqueOrEncodedStreamSplicingForbidden)
            );
        }
    }

    #[test]
    fn rejects_pre_hello_and_zero_epoch_logical_routing() {
        assert_eq!(
            classify_route(&RouteContext {
                encoding: StreamEncoding::DecodedLogical,
                phase: HandshakePhase::PreHello,
                session_epoch: Some(SessionEpoch::new(1).unwrap()),
                direction: Direction::Inbound,
                method: "ping",
            }),
            Err(TrafficPolicyError::PreHelloRoutingRejected)
        );
        assert_eq!(
            classify_route(&RouteContext {
                encoding: StreamEncoding::DecodedLogical,
                phase: HandshakePhase::Authenticated,
                session_epoch: None,
                direction: Direction::Inbound,
                method: "ping",
            }),
            Err(TrafficPolicyError::InvalidSessionEpoch)
        );
        assert_eq!(
            SessionEpoch::new(0),
            Err(TrafficPolicyError::InvalidSessionEpoch)
        );
    }

    #[test]
    fn monotonic_session_epoch_allocator_never_reuses_or_returns_zero() {
        let alloc = SessionEpochAllocator::new();
        let e1 = alloc.allocate().unwrap();
        let e2 = alloc.allocate().unwrap();
        let e3 = alloc.allocate().unwrap();
        assert_eq!(e1.get(), 1);
        assert_eq!(e2.get(), 2);
        assert_eq!(e3.get(), 3);
        assert!(e1 < e2 && e2 < e3);
    }

    #[test]
    fn separates_route_owner_observe_and_barrier_without_rust_to_js_fallthrough() {
        let epoch = SessionEpoch::new(1).unwrap();

        // Normal Slice 0 route: JsPaseo + observe=true + Proceed + InspectAndForward.
        let normal = classify_route(&RouteContext {
            encoding: StreamEncoding::DecodedLogical,
            phase: HandshakePhase::Authenticated,
            session_epoch: Some(epoch),
            direction: Direction::Inbound,
            method: "fetch_workspaces_request",
        })
        .unwrap();
        assert_eq!(
            normal,
            RouteDecision {
                owner: RouteOwner::JsPaseo,
                observe: true,
                barrier: BarrierOutcome::Proceed,
                disposition: RouteDisposition::InspectAndForward,
            }
        );

        // Inspector self-traffic: observe=false WITHOUT conflating with ForwardOpaque or altering owner.
        for self_method in [
            "gateway.traffic.stats",
            "gateway.traffic.stats.request",
            "gateway.traffic.recent",
            "gateway.traffic.recent.request",
        ] {
            let decision = classify_route(&RouteContext {
                encoding: StreamEncoding::DecodedLogical,
                phase: HandshakePhase::Authenticated,
                session_epoch: Some(epoch),
                direction: Direction::Inbound,
                method: self_method,
            })
            .unwrap();
            assert_eq!(decision.owner, RouteOwner::JsPaseo);
            assert!(!decision.observe);
            assert_eq!(decision.barrier, BarrierOutcome::Proceed);
            assert_eq!(decision.disposition, RouteDisposition::InspectAndForward);
            assert_ne!(decision.disposition, RouteDisposition::ForwardOpaque);
        }

        // Future Slice 1+ RustCore route: Wait or Reject NEVER falls through to JsPaseo.
        for blocked_barrier in [BarrierOutcome::Wait, BarrierOutcome::Reject] {
            let rust_decision = RouteDecision {
                owner: RouteOwner::RustCore,
                observe: true,
                barrier: blocked_barrier,
                disposition: RouteDisposition::HandleInRust,
            };
            assert_eq!(
                validate_route_execution(rust_decision, true),
                Err(TrafficPolicyError::CausalBarrierBlocked(blocked_barrier))
            );
        }

        let proceed_rust = RouteDecision {
            owner: RouteOwner::RustCore,
            observe: true,
            barrier: BarrierOutcome::Proceed,
            disposition: RouteDisposition::HandleInRust,
        };
        assert_eq!(
            validate_route_execution(proceed_rust, true),
            Ok(RouteOwner::RustCore)
        );
        assert_eq!(
            validate_route_execution(proceed_rust, false),
            Err(TrafficPolicyError::LiveAuthorizationDenied)
        );
    }

    #[test]
    fn ceilings_are_ceilings_only_and_never_freeze_live_revocations() {
        assert!(live_permission_allowed(true, true));
        assert!(!live_permission_allowed(true, false));
        // Live revocation immediately denies even if static ceiling still allows.
        assert!(!live_permission_allowed(false, true));
        assert!(!live_permission_allowed(false, false));
    }

    #[test]
    fn inflight_ledger_isolates_duplicate_ids_preserves_chunks_and_never_treats_stale_as_push() {
        let epoch = SessionEpoch::new(4).unwrap();
        let mut ledger = InFlightLedger::new();

        // Uncorrelated outbound event is Push; unknown correlated reply is StaleReply.
        assert_eq!(ledger.observe_outbound(epoch, None, false), OutboundFrameKind::Push);
        assert_eq!(
            ledger.observe_outbound(epoch, Some("stale-req"), false),
            OutboundFrameKind::StaleReply
        );
        assert_eq!(
            classify_outbound_frame(true, false, false),
            OutboundFrameKind::StaleReply
        );

        let key = RequestReservationKey {
            session_epoch: epoch,
            direction: Direction::Inbound,
            request_id: "req-42".into(),
        };
        let token = ledger.reserve(key.clone(), RouteOwner::JsPaseo).unwrap();
        assert_eq!(ledger.owner_of(&key), Some(RouteOwner::JsPaseo));

        // Duplicate reservation fails closed without touching the genuine in-flight entry.
        assert_eq!(
            ledger.reserve(key.clone(), RouteOwner::RustCore),
            Err(TrafficPolicyError::DuplicateRequestReservation)
        );
        assert_eq!(ledger.owner_of(&key), Some(RouteOwner::JsPaseo));
        assert_eq!(ledger.len(), 1);

        // Wrong token cannot release the genuine reservation.
        assert!(!ledger.release(&key, ReservationToken(token.0 + 1)));
        assert_eq!(ledger.len(), 1);

        // Intermediate chunks never remove the in-flight entry.
        assert_eq!(
            ledger.observe_outbound(epoch, Some("req-42"), true),
            OutboundFrameKind::Chunk
        );
        assert_eq!(ledger.chunk_count(&key), Some(1));
        assert_eq!(ledger.len(), 1);

        // Terminal reply matches the active entry; release removes it strictly with owning token.
        assert_eq!(
            ledger.observe_outbound(epoch, Some("req-42"), false),
            OutboundFrameKind::Terminal
        );
        assert!(ledger.release(&key, token));
        assert!(ledger.is_empty());
    }

    #[test]
    fn bounded_observer_drops_with_explicit_counter_under_backpressure() {
        let mut observer: BoundedObserver<u32> = BoundedObserver::with_default_capacity();
        assert_eq!(observer.capacity(), MAX_OBSERVER_CAPACITY);
        for i in 0..MAX_OBSERVER_CAPACITY as u32 {
            assert!(observer.try_push(i));
        }
        assert_eq!(observer.len(), MAX_OBSERVER_CAPACITY);
        assert_eq!(observer.dropped_count(), 0);

        for extra in 0..17u32 {
            assert!(!observer.try_push(10_000 + extra));
        }
        assert_eq!(observer.len(), MAX_OBSERVER_CAPACITY);
        assert_eq!(observer.dropped_count(), 17);
        assert_eq!(observer.pop(), Some(0));
        assert_eq!(observer.len(), MAX_OBSERVER_CAPACITY - 1);
    }

    #[test]
    fn atomic_traffic_metrics_track_connections_bytes_and_failures_without_allocating() {
        let metrics = TrafficMetrics::new();
        {
            let _guard = metrics.track_connection();
            metrics.record_bidirectional_bytes(128, 512);
            metrics.record_bytes(Direction::Inbound, 64);
            metrics.record_bytes(Direction::Outbound, 32);
            metrics.record_observer_drop();
            let live = metrics.snapshot();
            assert_eq!(live.connections_total, 1);
            assert_eq!(live.connections_active, 1);
            assert_eq!(live.bytes_client_to_upstream, 192);
            assert_eq!(live.bytes_upstream_to_client, 544);
            assert_eq!(live.observer_dropped, 1);
        }
        metrics.record_connection_failure();
        let after = metrics.snapshot();
        assert_eq!(after.connections_total, 1);
        assert_eq!(after.connections_active, 0);
        assert_eq!(after.connections_failed, 1);
    }
}
