# Development

## Prerequisites

- Rust with the toolchain pinned in the [release workflow](../.github/workflows/release.yml).
- Optional `gust` for distributed Rust compilation. Plain `cargo` supports the same options.
- Node.js 24+, Zig 0.17.1 on Linux, CMake, Zstd, and Python 3 for native backend builds.
- A sibling [hexu-paseo](https://github.com/hexuai/hexu-paseo/tree/0.23.3-hexu) checkout at the release's backend revision. Set `HEXU_PASEO_DIR` to use a different location.
- A sibling [hexu](https://github.com/hexuai/hexu) checkout for bundled plugins. Set `HEXU_PLUGINS_DIR` to point to a different checkout's `plugins/` directory.
- Go 1.27.5 for the Shared Board helper. Packaging builds it from `shared-board/transport` beside the native plugin in `plugin-runtime/prebuilt/`. Other plugin sets skip it.

## Build and test

Test the Rust launcher and gateway.

```sh
gust cargo test --locked -j 64
```

Run the Porffor compiler and runtime smoke checks.

```sh
make porffor-smoke PORFFOR_JOBS="$(nproc)"
```

Build the self-extracting server release.

```sh
make porffor-deps
make dist PORFFOR_JOBS="$(nproc)"
```

When testing a daemon, use a temporary home and a spare loopback port. Set `HOME`, `HEXU_HOME`, and `PASEO_HOME` to isolated directories. Keep the existing daemon on port 6767 available.

Run the Linux loopback benchmark against the gateway and a test backend. It measures round-trip latency, throughput, and gateway RSS.

```sh
gust cargo test --locked -j 64 --release -p hexu-server --test gateway benchmark -- --ignored --nocapture
```

## Gateway source map

| Path | Responsibility |
| --- | --- |
| `src/server.rs` | Unpacked `hexu-server` entry point for `daemon run`, `serve`, and CLI dispatch |
| `src/gateway_plugins.rs`, `src/gateway-plugins.json` | The gateway requires `gateway.public-origin` v1. Its dependency keeps the trusted [origin plugin](https://github.com/hexuai/hexu-core/tree/4ef53dd999fa13151daa9098f067bdd8fcfc6182/plugins/origin) loaded |
| `src/listener_config.rs` | Read the public URL, validate it through the bound service and keep the listener address independent |
| `src/gateway.rs` | Tokio listener, forwarding, and shutdown handling |
| `src/backend/mod.rs` | `Backend` lifecycle contract |
| `src/backend/paseo.rs` | `PaseoBackend`, sibling supervisor, and worker endpoint |
| `scripts/build-porffor-plugin-so.mjs`, `scripts/plugin-host/` | Compile plugin UIs for hexu-ui. `scripts/stage-plugin-ui-compiler.ts` adds both to `plugin-runtime/` of the package |
| `launcher/Cargo.toml`, `src/main.rs` | `hexu-server-launcher` package and extraction entry point |
| `scripts/stage-gateway.ts`, `porffor/gateway.patch` | Stage native compiler inputs and apply the gateway adapter patch to those copies |

## Make targets

| Target | Outcome |
| --- | --- |
| `make porffor-compiler` | Fetch pinned Porffor, apply local patches, and precompile |
| `make porffor-smoke` | Run native compiler, GC, FFI, and Node-parity smoke tests |
| `make porffor-latest` | Advance the Porffor pin to the latest upstream alpha and run smoke checks |
| `make gateway` | Compile the standalone Tokio gateway |
| `make porffor-cli` | Build the gateway and compile the sibling Paseo backend CLI |
| `make daemon` | Compile the backend supervisor and workers |
| `make dist` | Stage the gateway, backend executables, and plugins. Build the distribution launcher and write its checksum. |

## Releases

Use `hexu-server-v1.0.0` for the first Tokio gateway release and `hexu-server-vX.Y.Z` for future server releases. The server tag versions the bundle independently of its backend and plugins. The [release workflow](../.github/workflows/release.yml) also accepts legacy tags for compatibility.

1. Tag `hexu-server-vX.Y.Z` (or `vX.Y.Z-hexu-N`) and push.
2. `.github/workflows/release.yml` checks out `hexuai/hexu-paseo` and `hexuai/hexu` plugins, builds Linux x64 (on `sortie`), Windows x64 (`windows-2025` MSYS2 CLANG64), and optional macOS (`arm64`/`x64`), installs the Linux and Windows builds on clean runners to check that every plugin starts without compiling (`scripts/check-release.ts`), verifies `SHA256SUMS`, and publishes the GitHub release. The backend, the bundled plugins and the speech library come from `HEXU_PASEO_COMMIT`, `HEXU_PLUGINS_COMMIT` and `TRANSCRIBE_TAG`: raise them in a pull request to ship newer ones.
