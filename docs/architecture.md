# Architecture

Hexu 1.0 puts a standalone Tokio gateway between Hexu clients and the active backend. The gateway owns the client-facing listener and the backend process lifecycle. The backend implements the application protocol and owns sessions, state, and workers.

## v1.0 transparent forwarding

```mermaid
flowchart LR
    UI["hexu-ui and upstream Paseo UI"] <-->|Loopback TCP| Gateway["hexu-server Tokio gateway"]
    CLI["hexu CLI"] -->|Starts and manages| Gateway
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

- **Daemon mode.** `hexu-server daemon run` and `hexu-server serve` start the gateway in the foreground. They use `--listen` or `--port` first, then `PASEO_LISTEN`, then `daemon.listen` in the selected home's `config.json`. If none is set, they bind IPv4 loopback on `PORT` or port 6767. Managed `daemon start` launches the same gateway using the saved `daemon.listen` or the default `127.0.0.1:6767`. The gateway forwards to the worker's private ephemeral loopback TCP port. Paseo owns non-loopback and additional listeners, configured Unix sockets or named pipes, and direct local IPC, including the owner endpoint, TP3 Unix sockets, and TP3 shared memory.
- **Forwarding.** Tokio copies bytes in both directions with `TCP_NODELAY` on both TCP streams and one 64 KiB copy buffer per direction. HTTP and WebSocket use the same forwarding path. The gateway adds no protocol framing or extra application-level buffering.
- **Process lifecycle.** `PaseoBackend` launches the sibling `hexu-paseo-daemon` supervisor. The gateway handles Unix `SIGTERM` and `SIGINT` as graceful shutdown requests and sends `SIGHUP` to the backend for reload. Non-daemon commands run through the sibling `hexu-paseo` CLI. Links to `hexu-server` are resolved first, so siblings come from the release folder.
- **Client compatibility.** `hexu-paseo` retains pairing, admission, the `relay.paseo.sh` connection, and Paseo E2E handshake and encryption using `daemon-keypair.json`. Forwarding preserves the existing wire protocol and pairing for `hexu-ui` and upstream Paseo UI.
- **Recording.** The [Parquet plugin](https://github.com/hexuai/hexu/tree/main/plugins/parquet) subscribes to backend events when enabled. It is disabled by default. The Rust [`hexu-parquet` writer](https://github.com/hexuai/hexu/tree/main/plugins/parquet/writer) reads backend-agnostic NDJSON on stdin.
- **Plugin helpers.** Releases ship `hexu-parquet` and `hexu-agent-freeze` beside `hexu-server`. The gateway passes their paths to the plugins in `HEXU_PARQUET_WRITER` and `HEXU_FREEZE_HELPER`. It keeps a program that the user names in those variables or in `PASEO_PARQUET_WRITER`, and replaces a path inherited from another release.

The gateway waits for the private worker's `/api/health` response before accepting clients. The supervisor publishes the gateway PID and client-facing listener in `paseo.pid` for existing discovery tools. The worker atomically publishes its private port in the gateway's temporary directory on each start. Reload can replace the worker and its private port while the gateway keeps the client-facing listener bound.

## Crash records

`hexu-server` writes one JSON record per distinct crash to `~/.hexu/crashes` (`$HEXU_HOME/crashes`), with mode `0600`. A repeated crash raises `count` in its record. The newest 60 records are kept. hexu-ui reads them for its bug reports.

| `component` | Process | Found by |
| --- | --- | --- |
| `hexu-server` | `hexu-server` and its launcher | Panic hook. On Windows the launcher also records a fault of the server. |
| `hexu-paseo` | `hexu-paseo-daemon` | Exit status |
| `hexu-paseo` | `hexu-paseo-worker` | Supervisor entries and fatal errors in `daemon.log` |
| `plugin-compiler`, `plugin` | `hexu-paseo-plugin-compiler`, plugin processes | `HexuChild` entries in `daemon.log`, which `porffor/gateway.patch` adds |
| `speech-worker` | `hexu-paseo-speech-worker` | Its exit entry in `daemon.log` |

A crash is a fault signal (`SIGSEGV`, `SIGABRT`, `SIGBUS`, `SIGILL`, `SIGFPE`, `SIGTRAP`, `SIGSYS`), its Windows equivalent, or a nonzero exit that nobody asked for after the process was ready. `SIGKILL` and `SIGTERM` do not count.

Each record has the process ID, signal or exit code, version, release tag, uptime, backtrace if there is one, and up to 60 lines of the daemon log. Home folders, credentials, mail addresses, and pairing links are removed before the record is written. Of structured log entries only the time, level, names, message, and error are kept.

Not recorded: terminal workers, which outlive the daemon and have no parent that sees their exit status, and the `hexu-parquet` and `hexu-agent-freeze` helpers, which plugins start. A fault of the gateway itself leaves a record only on Windows.

The Rust `Backend` trait defines how the gateway starts, locates, checks, reloads, and stops a backend. A new adapter can serve the same client protocol through the gateway while keeping the CLI, UI, and installer contracts stable.

## Self-extracting release

1. The distribution launcher embeds a Zstd-compressed tar archive and a content-derived release ID. The archive contains the Tokio gateway, backend executable and helpers, and bundled plugins.
2. On first invocation, the launcher extracts and atomically publishes the archive under its release ID. Later invocations reuse that directory. The launcher then runs the unpacked `hexu-server`.
3. Installers and package managers can extract directly with `--unpack=<dir>`.

The launcher uses `HEXU_SERVER_DIR` when set. Its defaults are `$XDG_DATA_HOME/hexu-server` or `~/.local/share/hexu-server` on Unix and `%LOCALAPPDATA%/hexu-server` on Windows. `HEXUD_DIR` remains a migration fallback.

The [release workflow](../.github/workflows/release.yml) pins `HEXU_PASEO_COMMIT` to a revision of `hexu-paseo` on `0.23.3-hexu`. Each server tag records its own backend revision independently of the server version.

Tagged gateway builds pass their release identifier to the backend as `HEXU_SERVER_RELEASE_TAG`. The backend advertises it as the optional `hexuTag` field in the `server_info` greeting. The greeting's `version` field still reports the bundled Paseo version.

`make backend-sdk` applies `porffor/protocol.patch` before building the protocol validators. The gateway staging step applies `porffor/gateway.patch` to the disposable server and CLI sources.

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
| `plugin-runtime/build-porffor-plugin-so.mjs` | Compiler for plugin UIs, which hexu-ui runs with Node.js. It uses `esbuild` and `porf` of the same folder and the C compiler of the computer |
| `hexu-parquet` | Writer of the Parquet plugin |
| `hexu-agent-freeze` | Process helper of the [Agent Freeze plugin](https://github.com/hexuai/hexu/tree/main/plugins/agent-freeze) |
| Bundled plugins | First-party extensions from the umbrella repository |

Upstream interop markers (`--paseo-terminal-worker` and `paseo-terminal-worker-runtime.json`) remain part of the Paseo compatibility surface.

## Native backend packaging

Linux releases compile the Paseo programs against musl using Zig. The build verifies the static library sources against [the checksum manifest](../deps/static/sources.sha256). [Porffor patch 32](porffor-patches.md) routes native calls through [program](../deps/static/programs.c) and [speech](../deps/static/speech.c) symbol tables, including the PTY and Sherpa libraries. The transcription executable links dynamically against glibc 2.28 or later so it can load system GPU drivers.

See the [Hexu project architecture](https://github.com/hexuai/hexu/blob/main/docs/architecture.md) for repository ownership and the [development guide](development.md) for local builds.

## Planned v1.1+ gateway services

The Rust gateway will take over Paseo E2E handshake and encryption termination, pairing, and admission. It will reuse the existing `~/.paseo/daemon-keypair.json` and `server-id` so existing clients can reconnect without pairing again. The private hop to `hexu-paseo` will carry plaintext over access-controlled local IPC. Options include a `0600` Unix socket, a restricted named pipe, or a shared-memory ring.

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

The event bus will route decrypted frames and events across backends. The built-in, opt-in Parquet sink will reuse the Rust writer so each backend can record through the same path without a TypeScript plugin. Moving native plugins and Hexu services into the gateway will reduce the maintenance diff in the Paseo fork.

See the [platform roadmap](https://github.com/hexuai/hexu/blob/main/docs/roadmap.md) for the release sequence.

### Listener configuration and projection interface

Set `HEXU_GATEWAY_PUBLIC_URL` on the server process to declare the external
origin. Startup validates it and reports it in the server log. Use an HTTPS
origin such as `https://daemon.example.com` or a loopback HTTP origin for local
testing. Paths, user information, queries, and fragments are rejected. The
origin is independent of the bind address. It does not enable a proxy,
change admission, or alter pairing links.
Keep the v1.0 loopback listener local.

The Rust `projection` module accepts session upserts and removals from a
scoped, authorized producer. Subscribers receive a consistent snapshot and
subsequent changes in revision order. On lag, a revision mismatch, or
reconnect, start from a new snapshot. The transparent forwarding path has no
session event source attached to this interface.
