# hexu-server

Run the Hexu background service for the CLI and UI. The server release ships as a single self-extracting executable and includes a Tokio gateway, the Paseo backend, and first-party plugins.

## Install

On Linux and macOS, install the Hexu components with the [shell installer](https://hexu.ai/#install).

```sh
curl -fsSL https://hexu.ai/install.sh | sh
```

On Windows, use the [guided installer](https://github.com/hexuai/hexu#windows-x64).

For a standalone download, use the newest [server release](https://github.com/hexuai/hexu-server/releases) that contains the `hexu-server-<os>-<arch>` binary for your platform. Verify it against the matching `.sha256` file from that release. macOS files can arrive after Linux and Windows files.

## Run

| Command | Purpose |
| --- | --- |
| `hexu-server daemon run` | Run the service in the foreground |
| `hexu-server daemon run --help` | Show foreground listener and daemon-home options |
| `hexu-server --help` | List backend commands |
| `hexu-server --version` | Print the gateway release tag on tagged builds. Releases through v1.0.5 print the bundled backend version |
| `--unpack=./release` on a downloaded release executable | Extract the bundle to a new directory |

The default address, `127.0.0.1:6767`, is reachable from this computer.
Open the UI or run `hexu status` to check a managed installation. For a phone
or remote computer, see [CLI and remote hosts](https://github.com/hexuai/hexu/blob/main/docs/user/cli-and-hosts.md).

## Run from source

Test the launcher and gateway from the repository root.

```sh
git clone https://github.com/hexuai/hexu-server.git
cd hexu-server
gust cargo test --locked -j 64
```

To build the full release bundle, use [the development guide](docs/development.md) to set up the sibling checkouts and toolchain.

## Repository layout

| Path | Role |
| --- | --- |
| `src/` | Gateway entry point, forwarding, backend adapter, and launcher entry point |
| `launcher/` | Self-extracting launcher crate |
| `porffor/` | Native backend compiler patches and smoke tests |
| `deps/` | Native PTY, terminal, and speech dependencies |
| `scripts/` | Bundle staging and verification |

## Documentation

- [Documentation index](docs/README.md)
- [Architecture and bundled executables](docs/architecture.md)
- [Development guide](docs/development.md)
- [Porffor patches reference](docs/porffor-patches.md)
- [Agent guidelines](AGENTS.md)

## Related repositories

| Repository | Role |
| --- | --- |
| [hexuai/hexu](https://github.com/hexuai/hexu) | Windows installer, desktop packages, platform docs, and first-party plugins |
| [hexuai/hexu-cli](https://github.com/hexuai/hexu-cli) | CLI and shell installer |
| [hexuai/hexu-ui](https://github.com/hexuai/hexu-ui) | Native desktop, web, and mobile UI |
| [hexuai/hexu-paseo](https://github.com/hexuai/hexu-paseo) | Paseo backend |
