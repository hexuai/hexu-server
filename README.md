# hexu-server

Run the Hexu background gateway and service for the CLI, desktop app, web client, and mobile apps. Each release ships as a single self-extracting executable containing the Tokio gateway, warm-handover controller, native WASM plugin host, compiled `hexu-paseo` backend, and bundled plugins.

## Install

On Linux and macOS, install the Hexu components with the [shell installer](https://hexu.ai/#install):

```sh
curl -fsSL https://hexu.ai/install.sh | sh
```

On Linux x64 and Windows x64, you can also run the guided GUI installers (`hexu-installer-linux-x64` or `hexu-installer-windows-x64.exe`) from [`hexuai/hexu` Releases (`hexu-packages-v*`)](https://github.com/hexuai/hexu/releases).

For a standalone download, use the newest [server release](https://github.com/hexuai/hexu-server/releases) that contains the `hexu-server-<os>-<arch>` binary for your platform and verify it against the matching `.sha256` sidecar or `SHA256SUMS`. macOS assets can attach after Linux and Windows assets.

## Run

| Command | Purpose |
| --- | --- |
| `hexu-server daemon run` | Run the gateway and supervised backend in the foreground (`serve` is an alias) |
| `hexu-server daemon run --help` | Show foreground options: `--home <path>`, `--listen <target>`, `--port <port>`, `-h`/`--help` |
| `hexu-server daemon handover` | Warm a replacement gateway and perform atomic listener handover (`updates.replacement` v1) |
| `hexu-server --help` | List backend CLI commands forwarded to the sibling `hexu-paseo` executable |
| `hexu-server --version` / `-V` | Verify bundled `hexu-paseo --version` succeeds, then print the gateway release tag on tagged builds (`paseo --version` prints the backend version; releases through `v1.0.5` printed the backend version) |
| `<release-binary> --unpack=./release` | Extract a downloaded self-extracting release executable to a directory |

Listener precedence for `daemon run` / `serve`: `--listen` or `--port`, then `PASEO_LISTEN`, then `daemon.listen` in `config.json`, then `PORT`, defaulting to `127.0.0.1:6767` (loopback only).

Open `hexu-ui` or run `hexu status` to check a managed installation. For phones or remote computers, see [CLI and remote hosts](https://github.com/hexuai/hexu/blob/main/docs/user/cli-and-hosts.md).

## Run from source

Test the launcher, gateway, warm-handover FSM, capability scope parser, and WASM host from the repository root:

```sh
git clone https://github.com/hexuai/hexu-server.git
cd hexu-server
gust cargo test --locked -j 64
```

To build the full self-extracting release bundle, follow [the development guide](docs/development.md) to prepare sibling checkouts and the Porffor toolchain.

## Repository layout

| Path | Role |
| --- | --- |
| `src/` | Gateway entry point (`server.rs`), Tokio forwarding (`gateway.rs`), warm handover (`handover.rs`), native WASM host (`wasm.rs`), capability scopes (`capability_scope.rs`), backend adapter (`backend/`), and launcher entry point (`main.rs`) |
| `launcher/` | Self-extracting Zstd/tar launcher crate |
| `porffor/` | Native backend compiler patches (25 compiler/runtime patches plus 1 dependency patch) and smoke tests |
| `deps/` | Native PTY, terminal, and speech dependencies |
| `scripts/` | Bundle staging, plugin UI compiler, and release verification |

## Documentation

- [Documentation index](docs/README.md)
- [Architecture, warm handover, WASM host limits, and bundle layout](docs/architecture.md)
- [Capability scope configuration](docs/capability-scopes.md)
- [Development guide](docs/development.md)
- [Porffor patches reference](docs/porffor-patches.md)
- [Agent guidelines](AGENTS.md)

## Related repositories

| Repository | Role |
| --- | --- |
| [hexuai/hexu](https://github.com/hexuai/hexu) | Linux/Windows GUI installers, unified desktop packages (`hexu-packages-v*`), platform docs, and bundled plugins |
| [hexuai/hexu-cli](https://github.com/hexuai/hexu-cli) | Standalone Rust CLI and `install.sh` |
| [hexuai/hexu-ui](https://github.com/hexuai/hexu-ui) | Native desktop, web, and mobile-shared UI |
| [hexuai/hexu-core](https://github.com/hexuai/hexu-core) | Shared Rust crates and contracts |
| [hexuai/hexu-paseo](https://github.com/hexuai/hexu-paseo) | Paseo backend (`0.23.3-hexu`) |
| [hexuai/hexu-plugins](https://github.com/hexuai/hexu-plugins) | SHA-pinned community Plugin Shop |
