# hexu-server

Run the Hexu background service for the CLI and UI. The Hexu 1.0 distribution installs as a single self-extracting executable and includes a Tokio gateway, the Paseo backend, and first-party plugins.

## Install

Install the Hexu components with the [Hexu installer](https://hexu.ai):

```sh
curl -fsSL https://hexu.ai/install.sh | sh
```

For a standalone download, choose the `hexu-server-<os>-<arch>` artifact for your platform from [server releases](https://github.com/maci0/hexu-server/releases).

## Run

| Command | Purpose |
| --- | --- |
| `hexu-server daemon run` | Run the service in the foreground |
| `hexu-server --help` | List executable commands |
| `hexu-server --unpack=./release` | Extract the release bundle to a new directory |

The default client-facing address is `127.0.0.1:6767`. Open the UI or run `hexu status` to check a managed installation.

## Run from source

Test the launcher and gateway from the repository root.

```sh
git clone https://github.com/maci0/hexu-server.git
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
| [maci0/hexu](https://github.com/maci0/hexu) | Platform documentation, first-party plugins, skills, and examples |
| [maci0/hexu-cli](https://github.com/maci0/hexu-cli) | CLI and installers |
| [maci0/hexu-ui](https://github.com/maci0/hexu-ui) | Native desktop, web, and mobile UI |
| [maci0/hexu-paseo](https://github.com/maci0/hexu-paseo) | Paseo backend |
