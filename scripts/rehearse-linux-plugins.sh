#!/bin/bash
set -euo pipefail
variant=$1
base="$RUNNER_TEMP/hexu-plugin-benchmark"
export HEXU_PASEO_DIR="$PWD/.deps/hexu-paseo"
export HEXU_PLUGINS_DIR="$PWD/.deps/hexu/plugins"
export PORFFOR_JOBS=4
export ZIG_TARGET=x86_64-linux-musl
if [[ "$variant" == prepare ]]; then
  make porffor-deps
  make patches backend-build
  make porffor-regexp-check PORFFOR_JOBS=4
  porf_dir=$(find "$PWD/.scratch/porffor" -mindepth 1 -maxdepth 1 -type d -print -quit)
  export PORF_ROOT="$porf_dir"
  export PORF_CXX="$PWD/scripts/zig-cc.sh c++"
  node --experimental-import-text --input-type=module <<'JS'
globalThis.Prefs = {musl: true};
const root = process.env.PORF_ROOT;
const { ensureUWebSockets } = await import(root + "/compiler/uwebsockets.js");
const { adaBuild } = await import(root + "/compiler/ada.js");
ensureUWebSockets();
adaBuild(process.env.PORF_CXX, "benchmark");
JS
  mkdir -p "$base/stage"
  node scripts/stage-bundled-plugins.ts "$HEXU_PLUGINS_DIR" "$base/stage/plugins"
  node "$HEXU_PASEO_DIR/packages/server/scripts/build-plugin-runtime.mjs" \
    --outdir "$base/stage/plugin-runtime" --porffor-deps "$HOME/.cache/porffor/deps" --revision "${porf_dir##*/}"
  exit 0
fi
export PORF_ENTRY
PORF_ENTRY=$(find "$PWD/.scratch/porffor/" -path '*/runtime/index.js' -print -quit)
static=$(find "$PWD/builds/static" -mindepth 1 -maxdepth 1 -type d -name 'x86_64-linux-musl-*' -print -quit)
export CC="$PWD/scripts/zig-cc.sh" CXX="$PWD/scripts/zig-cc.sh c++"
export PKG_CONFIG_PATH= PKG_CONFIG_LIBDIR="$static/lib/pkgconfig" CC_FLAGS=-DPORF_FFI_LINKED
export CC_LIBS="-static -L$static/lib -lporf-linked -lsqlite3"
export HEXU_PLUGIN_JOBS=2 HEXU_PLUGIN_CACHE_DIR="$base/cache-$variant"
if [[ "$variant" == warm ]]; then
  export HEXU_PLUGIN_CACHE_PREVIOUS="$base/cache-cold"
fi
stage="$base/$variant"
mkdir -p "$stage"
cp -a "$base/stage/." "$stage/"
TIMEFORMAT="$variant plugin build took %3R seconds"
time node scripts/precompile-bundled-plugins.ts "$stage"
(cd "$stage" && find aot-plugins plugin-runtime/prebuilt -type f -print0 | sort -z | xargs -0 sha256sum) > "$base/$variant.sha256"
test "$(find "$stage/aot-plugins" -name '*.so' | wc -l)" -eq 8
test "$(find "$stage/plugin-runtime/prebuilt" -name '*.plugin' | wc -l)" -eq 10
if [[ "$variant" == warm ]]; then diff -u "$base/cold.sha256" "$base/warm.sha256"; fi
