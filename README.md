# hexu-server

The native background service launcher and ahead-of-time (AOT) packaging toolchain for **hexu**.

`hexu-server` compiles backend runtimes into fast, self-extracting native binaries (`hexu-server-<os>-<arch>`), starting with the `hexu-paseo` backend built via pinned Porffor plus static C/C++ libraries.

Website: [https://hexu.ai](https://hexu.ai)

## Install

Download `hexu-server-<os>-<arch>` from [Releases](https://github.com/maci0/hexu-server/releases), or install through `hexu`:

```sh
curl -fsSL https://hexu.ai/install.sh | sh
```

## Run from source

Test the Rust self-extracting launcher crate using `gust` (or plain `cargo`):

```sh
git clone https://github.com/maci0/hexu-server.git
cd hexu-server
HOME=/home/maci gust cargo test --locked -j 64
```

Run the Porffor compiler/runtime smoke suite (requires Node.js 24+ and Zig 0.17.1 on Linux):

```sh
make porffor-smoke PORFFOR_JOBS=$(nproc)
```

Build a full self-extracting release binary against sibling `../hexu-paseo` and `../hexu/plugins` checkouts (or `HEXU_PASEO_DIR` / `HEXU_PLUGINS_DIR`):

```sh
make porffor-deps
make dist PORFFOR_JOBS=$(nproc)
```

## Repository layout

| Path | Role |
| --- | --- |
| `Cargo.toml`, `src/main.rs` | Rust self-extracting launcher (`hexu-server`) |
| `porffor-revision` | Pinned `CanadaHonk/porffor` commit |
| `porffor/patches/` | 20 Porffor compiler and runtime patches |
| `porffor/node-modules-patches/` | Dependency patches applied during AOT builds (`bcryptjs-cipher.patch`) |
| `porffor/smoke/` | Porffor runtime and Node-parity smoke tests |
| `deps/static/` | Static musl/glibc FFI tables (`programs.c`, `speech.c`) and library SHA-256 manifest |
| `deps/pty/` | Native PTY C library (`libhexu-paseo-pty`) |
| `deps/xterm/` | Vendored headless xterm sources for the terminal worker |
| `deps/sherpa/` | Local speech FFI shim (`libhexu-paseo-sherpa`) |
| `deps/transcribe/` | Local transcription runner (`hexu-paseo-transcribe`) |
| `deps/tp3-napi/` | Native TurboPaseo v3 wire encoder |
| `scripts/` | Build, plugin staging, and verification scripts |

## Packaged binaries

| Binary | Role |
| --- | --- |
| `hexu-server` | Self-extracting service launcher and CLI entrypoint |
| `hexu-paseo-daemon` | Paseo backend supervisor |
| `hexu-paseo-worker` | Paseo backend daemon worker |
| `hexu-paseo-terminal-worker` | Isolated terminal worker |
| `hexu-paseo-speech-worker` | Local speech worker (Sherpa + transcribe.cpp) |
| `hexu-paseo-transcribe` | Local transcription subprocess |
| `hexu-paseo-plugin-compiler` | Native plugin compiler sidecar |
| `libhexu-paseo-pty`, `libhexu-paseo-sherpa` | Native libraries (statically linked on Linux) |

Upstream interop markers (`--paseo-terminal-worker`, `paseo-terminal-worker-runtime.json`) remain intact for compatibility with existing Paseo homes.

## Documentation

- [Documentation index](docs/README.md)
- [Architecture](docs/architecture.md)
- [Development guide](docs/development.md)
- [Porffor patches reference](docs/porffor-patches.md)
- [Agent guidelines](AGENTS.md)

## Related repositories

- [maci0/hexu](https://github.com/maci0/hexu): umbrella documentation, plugins, and examples
- [maci0/hexu-cli](https://github.com/maci0/hexu-cli): CLI manager and installers
- [maci0/hexu-ui](https://github.com/maci0/hexu-ui): native desktop, web, and mobile UI
- [maci0/hexu-paseo](https://github.com/maci0/hexu-paseo): Paseo backend runtime
