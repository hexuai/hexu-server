# Development

## Prerequisites

- Rust 1.89+ (CI pins `1.101.0`)
- `gust` for distributed/cached Rust compilation (optional; plain `cargo` works identically)
- Node.js 24+, Zig 0.17.1 (Linux), CMake, Zstd, and Python 3
- Sibling `../hexu-paseo` checkout (or `HEXU_PASEO_DIR`) for full backend builds

## Build and test

Test the Rust launcher crate:

```sh
gust cargo test --locked -j 64
```

Run the Porffor compiler and runtime smoke checks:

```sh
make porffor-smoke PORFFOR_JOBS=$(nproc)
```

Build the full self-extracting server binary:

```sh
make porffor-deps
make dist PORFFOR_JOBS=$(nproc)
```

## Make targets

| Target | Outcome |
| --- | --- |
| `make porffor-compiler` | Fetch pinned Porffor, apply `porffor/patches/*.patch`, run precompile |
| `make porffor-smoke` | Run all native compiler, GC, FFI, and Node-parity smoke tests |
| `make porffor-latest` | Advance `porffor-revision` to upstream latest alpha and run smoke checks |
| `make porffor-cli` | Compile `hexu-server` CLI binary |
| `make daemon` | Compile supervisor, worker, terminal worker, and speech worker |
| `make dist` | Package `dist/hexu-server-<host>` + `.sha256` + license notice |

## Releases

1. Tag `hexu-server-vX.Y.Z` (or `vX.Y.Z-hexu-N`) and push.
2. `.github/workflows/release.yml` checks out `maci0/hexu-paseo` and `maci0/hexu` plugins, builds Linux x64 (on `sortie`), Windows x64 (`windows-2025` MSYS2 CLANG64), and optional macOS (`arm64`/`x64`), verifies `SHA256SUMS`, and publishes the GitHub release. Bundled plugins come from the `maci0/hexu` commit in `HEXU_PLUGINS_COMMIT`: raise it in a pull request to ship newer ones.
