# Architecture

Hexu 1.0 puts a standalone Tokio gateway between Hexu clients and the active backend. The gateway owns the client-facing TCP listener, warm-handover replacement, and backend process lifecycle. The backend implements the application protocol and owns sessions, state, and workers.

## Table of Contents

- [v1.0 transparent forwarding](#v10-transparent-forwarding)
- [Warm-handover updates](#warm-handover-updates)
- [WASM server plugin host](#wasm-server-plugin-host)
- [Crash records](#crash-records)
- [Self-extracting release](#self-extracting-release)
- [Bundle ownership](#bundle-ownership)
- [Native backend packaging](#native-backend-packaging)
- [Planned v1.1+ gateway services](#planned-v11-gateway-services)

## v1.0 transparent forwarding

```mermaid
flowchart LR
    UI["hexu-ui and upstream Paseo UI"] <-->|Loopback TCP| Gateway["hexu-server Tokio gateway"]
    CLI["hexu CLI"] -->|Starts, updates, hands over| Gateway
    UI <-->|Remote connections| Relay["relay.paseo.sh"]
    Relay <-->|Paseo E2E channel| Worker["hexu-paseo worker"]
    Gateway <-->|Private loopback TCP| Worker
    Gateway --> Boundary["Backend trait"]
    Boundary --> Adapter["PaseoBackend"]
    Adapter -->|Supervises| Supervisor["hexu-paseo-daemon"]
    Supervisor -->|Manages| Worker
    Worker -->|Backend events| Plugin["Parquet plugin, opt-in"]
    Plugin -->|NDJSON on stdin| Writer["hexu-parquet"]
```

- **Daemon mode:** `hexu-server daemon run` and `hexu-server serve` start the gateway in the foreground. Listener precedence is `--listen` or `--port`, then `PASEO_LISTEN`, then `daemon.listen` in the selected home's `config.json`, then `PORT`, defaulting to `127.0.0.1:6767`. Managed `daemon start` launches the same gateway using saved `daemon.listen` or `127.0.0.1:6767`. The gateway forwards to the worker's private ephemeral loopback TCP port. Paseo owns non-loopback and additional listeners, configured Unix sockets or named pipes, and direct local IPC (`owner.sock`, `tp3.sock`, and TP3 shared memory).
- **Forwarding:** Tokio copies bytes in both directions with `TCP_NODELAY` on both TCP streams and one 64 KiB copy buffer per direction. HTTP and WebSocket share the same forwarding path with no extra framing or application buffering.
- **Process lifecycle:** `PaseoBackend` launches the sibling `hexu-paseo-daemon` supervisor. The gateway handles Unix `SIGTERM` and `SIGINT` as graceful shutdown requests and forwards `SIGHUP` for reload. Non-daemon commands pass through to the sibling `hexu-paseo` CLI. Symlinks to `hexu-server` resolve via `canonicalize` first on Unix so sibling binaries come from the active release directory.
- **Client compatibility:** `hexu-paseo` retains pairing, admission, the `relay.paseo.sh` connection, and Paseo E2E handshake and encryption using `daemon-keypair.json`. Forwarding preserves wire protocol and pairing for both `hexu-ui` and upstream Paseo UI.
- **Recording:** The [Parquet plugin](https://github.com/hexuai/hexu/tree/main/plugins/parquet) subscribes to backend events when enabled (disabled by default). The Rust [`hexu-parquet` writer](https://github.com/hexuai/hexu/tree/main/plugins/parquet/writer) reads backend-agnostic NDJSON on stdin.
- **Plugin helpers:** Releases ship `hexu-parquet` and `hexu-agent-freeze` beside `hexu-server`. The gateway passes their paths via `HEXU_PARQUET_WRITER` and `HEXU_FREEZE_HELPER`, keeping user-configured overrides (or `PASEO_PARQUET_WRITER`) and replacing paths inherited from an older release.

The gateway waits for the private worker's `/api/health` response before accepting clients. The supervisor publishes the gateway PID and client-facing listener in `paseo.pid` for discovery tools. The worker atomically publishes its private port in the gateway's temporary directory on each start.

## Warm-handover updates

`src/handover.rs` implements the `updates.replacement` v1 control plane so `hexu restart`, `hexu update --apply`, and `systemctl --user reload hexu.service` can start and verify a replacement gateway before switching traffic:

- **Deterministic state machine (`HandoverFsm`):** Single-owner states `Idle -> Warming -> Ready -> HandedOver -> Draining -> RolledBack` guarded by monotonic `Instant` deadlines (`warmup`, `cutover`, `drain`). Invalid transitions and post-commit rollbacks are rejected.
- **Control record (`handover.json`):** A running gateway writes its PID, private control endpoint, and auth token to `<home>/handover.json`. `hexu-server daemon handover` connects to that control endpoint to drive the replacement.
- **Phase 1 (background warm-up and rollback):** The replacement starts in standby mode and signals readiness via single-shot event notification (no polling loop) while the existing gateway continues serving live traffic. If the replacement crashes, exits nonzero, or times out before commit, `HandoverFsm` enters `RolledBack`, leaving the existing gateway active with zero dropped live traffic.
- **Phase 2 (atomic listener cutover):** On Unix, the gateway transfers its listening socket fd to the standby process over `SCM_RIGHTS` (set `HEXU_HANDOVER_DISABLE_SCM_RIGHTS=1` to disable; Windows uses `commit_bind`). On Linux under systemd (`Type=notify`, `NotifyAccess=all`), `src/systemd.rs` sends `MAINPID=<new_pid>\nREADY=1\n` via `sd_notify`.
- **Client reconnect behavior (established WebSocket sessions):** Listener fd transfer prevents connection refusals for newly arriving connections during cutover, while established WebSocket connections are **not** migrated in-place without closing. Instead, before draining, established WebSocket clients receive a `daemon_handover` status notice and close code `1012` (`warm_handover`). Clients that support `features.warmHandover` (such as `hexu-ui`) reconnect immediately and silently to the new gateway; clients without it use standard reconnect backoff.

## WASM server plugin host

`src/wasm.rs` provides an import-free ABI v1 WebAssembly guest runner using `wasmi` for packaged daemons without a JavaScript engine. The parent daemon owns plugin settings, validates replies, and enforces wall-clock deadlines; `src/wasm.rs` enforces deterministic sandbox and resource limits:

| Limit / invariant | Value |
| --- | --- |
| Host imports | None (strictly import-free guest; modules with imports are rejected) |
| Start function & multi-memory | `allow_start_fn(false)`, `wasm_multi_memory(false)`, `EnforcedLimits::strict()` |
| Max module binary size | `512 KiB` (`524,288` bytes) |
| Max single request or response message | `512 KiB` (`524,288` bytes) |
| Max wire frame size | `2 MiB` (`2,097,152` bytes) |
| Linear memory cap | `16 MiB` (`16,777,216` bytes), `1` instance, `1` memory, `trap_on_grow_failure(true)` |
| Table cap | `1` table, max `4,096` elements |
| Fuel budget | `20,000,000` for shutdown; `20,000,000 + request_bytes * 1024` per eval call |
| Exports | Required: `memory`, `hexu_input_v1`, `hexu_eval_v1`; optional: `hexu_server_shutdown` |

## Crash records

`hexu-server` writes one JSON record per distinct crash to `~/.hexu/crashes` (`$HEXU_HOME/crashes`), with mode `0600`. A repeated crash increments `count` in its record. The newest 60 records are retained and surfaced in `hexu-ui` Bug reports.

| `component` | Process | Detected by |
| --- | --- | --- |
| `hexu-server` | `hexu-server` and its launcher | Panic hook (on Windows the launcher also records faults of the server) |
| `hexu-paseo` | `hexu-paseo-daemon` | Exit status |
| `hexu-paseo` | `hexu-paseo-worker` | Supervisor entries and fatal errors in `daemon.log` |
| `plugin-compiler`, `plugin` | `hexu-paseo-plugin-compiler`, plugin processes | `HexuChild` entries in `daemon.log` added by `porffor/gateway.patch` |
| `speech-worker` | `hexu-paseo-speech-worker` | Exit entry in `daemon.log` |

A crash is a fault signal (`SIGSEGV`, `SIGABRT`, `SIGBUS`, `SIGILL`, `SIGFPE`, `SIGTRAP`, `SIGSYS`), its Windows equivalent, or an unrequested nonzero exit after readiness. `SIGKILL` and `SIGTERM` are excluded.

Each record stores PID, signal or exit code, version, release tag, uptime, optional backtrace, and up to 60 sanitized `daemon.log` lines. Home paths, credentials, email addresses, and pairing links are stripped before writing.

Not recorded: detached terminal workers (which outlive the daemon) and plugin-spawned helpers (`hexu-parquet`, `hexu-agent-freeze`). A native fault of the gateway itself leaves a crash record only on Windows.

The Rust `Backend` trait defines how the gateway starts, locates, checks, reloads, and stops a backend so new adapters can serve the same client protocol while keeping CLI, UI, and installer contracts stable.

## Self-extracting release

1. The distribution launcher embeds a Zstd-compressed tar archive and a content-derived release ID containing the Tokio gateway, backend executables and helpers, and bundled plugins.
2. On first invocation, the launcher extracts and atomically publishes the archive under its release ID. Later invocations reuse that directory and run the unpacked `hexu-server`.
3. Installers and package managers can extract directly with `--unpack=<dir>`.

The launcher reads `HEXU_SERVER_DIR` when set. Defaults are `$XDG_DATA_HOME/hexu-server` or `~/.local/share/hexu-server` on Unix and `%LOCALAPPDATA%/hexu-server` on Windows (`HEXUD_DIR` remains a migration fallback).

The [release workflow](../.github/workflows/release.yml) pins `HEXU_PASEO_COMMIT` to a revision of `hexu-paseo` on `0.23.3-hexu`. Each server tag records its own backend revision independently of the server version.

Tagged gateway builds embed `HEXU_SERVER_RELEASE_TAG` and pass it to the backend so `server_info` advertises it in the optional `hexuTag` field while `version` continues to report the bundled Paseo version.

`make backend-sdk` applies `porffor/protocol.patch` before building protocol validators. Gateway staging applies `porffor/gateway.patch` to disposable server and CLI copies.

## Bundle ownership

| Component | Role |
| --- | --- |
| `hexu-server-launcher` | Cargo binary distributed as `hexu-server-<os>-<arch>` |
| `hexu-server` | Unpacked Tokio gateway |
| `hexu-paseo` | Backend CLI entry point |
| `hexu-paseo-daemon`, `hexu-paseo-worker` | Backend supervisor and daemon worker |
| `hexu-paseo-terminal-worker`, `libhexu-paseo-pty` | Terminal isolation and PTY support |
| `hexu-paseo-speech-worker`, `hexu-paseo-transcribe`, `libhexu-paseo-sherpa` | Speech processing |
| `hexu-paseo-plugin-compiler` | Native plugin compiler sidecar |
| `plugin-runtime/build-porffor-plugin-so.mjs` | Plugin UI compiler run by `hexu-ui` with Node.js, bundled `esbuild` + `porf`, and the host C compiler |
| `hexu-parquet` | Writer for the Parquet plugin |
| `hexu-agent-freeze` | Process helper for the [Agent Freeze plugin](https://github.com/hexuai/hexu/tree/main/plugins/agent-freeze) |
| Bundled plugins | First-party extensions from `hexuai/hexu` |

Upstream interop markers (`--paseo-terminal-worker` and `paseo-terminal-worker-runtime.json`) remain part of the Paseo compatibility surface.

## Native backend packaging

Linux releases compile the Paseo programs against musl using Zig. The build verifies static library sources against [the checksum manifest](../deps/static/sources.sha256). [Porffor patch 32](porffor-patches.md#32-runtimenodeffi-use-statically-linked-libraries) routes native calls through [program](../deps/static/programs.c) and [speech](../deps/static/speech.c) symbol tables, including PTY and Sherpa libraries. The transcription executable links dynamically against glibc 2.28 or later so it can load system GPU drivers.

See the [Hexu project architecture](https://github.com/hexuai/hexu/blob/main/docs/architecture.md) for repository ownership and the [development guide](development.md) for local builds.

## Planned v1.1+ gateway services

The Rust gateway will take over Paseo E2E handshake and encryption termination, pairing, and admission while reusing existing `~/.paseo/daemon-keypair.json` and `server-id` so paired clients reconnect without re-pairing. The private hop to `hexu-paseo` will carry plaintext over access-controlled local IPC (`0600` Unix socket, restricted named pipe, or shared-memory ring).

```mermaid
flowchart LR
    Clients["Paired clients"] <-->|Paseo E2E channel| Gateway["hexu-server handshake, admission, and E2E termination"]
    Clients <-->|Paired relay| Relay["relay.paseo.sh"]
    Relay <-->|Paseo E2E channel| Gateway
    Identity["Existing daemon keypair and server ID"] --> Gateway
    Gateway <--> Bus["Unified event bus and backend routing"]
    Bus <-->|Private, unencrypted IPC| Paseo["hexu-paseo"]
    Bus <--> Other["Native Rust backends and alternative harnesses"]
    Bus -->|Opt-in recording| Recorder["Built-in Parquet sink"]
    Recorder --> Writer["hexu-parquet"]
    Bus <--> Services["Native plugins and Hexu services"]
```

The event bus will route decrypted frames and events across backends. The built-in, opt-in Parquet sink will reuse `hexu-parquet` across backends without requiring a TypeScript plugin. See the [platform roadmap](https://github.com/hexuai/hexu/blob/main/docs/roadmap.md) for sequence details.

### Listener configuration and projection interface

Set `HEXU_GATEWAY_PUBLIC_URL` on `hexu-server` to declare an external origin (`src/listener_config.rs`). Startup validates it and logs it to stderr. Use an HTTPS origin (such as `https://daemon.example.com`) or a loopback HTTP origin for local testing; paths, userinfo, queries, and fragments are rejected. The declared origin does not enable a proxy, change admission, or alter pairing links.

The Rust `projection` module (`src/projection/mod.rs`) accepts session upserts and removals from a scoped, authorized producer. Subscribers receive a consistent snapshot followed by ordered revision deltas; on lag, revision mismatch, or reconnect, clients resync from a fresh snapshot. The v1.0 transparent forwarding path does not attach a live session event source to this interface.
