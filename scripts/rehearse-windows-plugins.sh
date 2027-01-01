#!/bin/bash
set -euo pipefail
workspace=$(cygpath -m "$PWD")
out="$workspace/.deps/benchmark"
export PORFFOR_JOBS=4
export NODE_OPTIONS=--max-old-space-size=6144
if [[ "$1" == prepare ]]; then
  make porffor-compiler porffor-deps
  make patches backend-build
  entry=$(find .scratch/porffor -path '*/runtime/index.js' -print -quit)
  cygpath -m "$PWD/$entry" > "$out.entry"
  export PORF_ROOT
  PORF_ROOT=$(dirname "$(dirname "$(cat "$out.entry")")")
  node --experimental-import-text --input-type=module <<'JS'
import { pathToFileURL } from "node:url";
globalThis.Prefs = {musl: false};
const porf = process.env.PORF_ROOT;
const { ensureUWebSockets } = await import(pathToFileURL(porf + "/compiler/uwebsockets.js"));
const { adaBuild } = await import(pathToFileURL(porf + "/compiler/ada.js"));
ensureUWebSockets();
adaBuild(process.env.CXX, "benchmark");
JS
  plugin_root="$out/plugin-inputs"
  mkdir -p "$plugin_root"
  cp -a "$HEXU_PLUGINS_DIR/alias" "$HEXU_PLUGINS_DIR/subscriptions" "$plugin_root/"
  node scripts/stage-bundled-plugins.ts "$plugin_root" "$out/stage/plugins"
  deps=$(node -p 'require("node:path").join(require("node:os").homedir(), ".cache", "porffor", "deps")')
  node "$HEXU_PASEO_DIR/packages/server/scripts/build-plugin-runtime.mjs" \
    --outdir "$out/stage/plugin-runtime" --porffor-deps "$deps" --revision "${PORF_ROOT##*/}"
  exit 0
fi
export PORF_ENTRY
PORF_ENTRY=$(cat "$out.entry")
stage="$out/$1"
mkdir -p "$stage"
cp -a "$out/stage/." "$stage/"
export HEXU_PLUGIN_JOBS=2 HEXU_SERVER_PLUGIN_JOBS=2
if [[ "$1" == serial ]]; then
  export HEXU_PLUGIN_JOBS=1 HEXU_SERVER_PLUGIN_JOBS=1
fi
export HEXU_PLUGIN_CACHE_DIR="$out/cache-$1"
if [[ "$1" == warm ]]; then
  export HEXU_PLUGIN_CACHE_PREVIOUS="$out/cache-parallel"
fi
script=scripts/precompile-bundled-plugins.ts
TIMEFORMAT="$1 plugin build took %3R seconds"
time node "$script" "$stage"
(cd "$stage" && find aot-plugins plugin-runtime/prebuilt -type f -print0 | sort -z | xargs -0 sha256sum) > "$out/$1.sha256"
export RELEASE_STAGE="$stage"
node --input-type=module <<'JS'
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
for (const [relative, extension] of [['aot-plugins', '.dll'], ['plugin-runtime/prebuilt', '.plugin.exe']]) {
  const path = join(process.env.RELEASE_STAGE, relative);
  const files = readdirSync(path).filter((name) => name.endsWith(extension));
  if (files.length !== 2) throw new Error(`Expected two ${extension} files`);
  for (const name of files) {
    const file = readFileSync(join(path, name));
    const header = file.readUInt32LE(60);
    if (file.toString("ascii", 0, 2) !== "MZ" || file.readUInt16LE(header + 4) !== 0x8664) {
      throw new Error(`Invalid Windows x64 PE artifact ${name}`);
    }
  }
}
JS
if [[ "$1" == parallel ]]; then
  diff -u <(cut -d ' ' -f 3- "$out/serial.sha256") <(cut -d ' ' -f 3- "$out/parallel.sha256")
fi
if [[ "$1" == warm ]]; then diff -u "$out/parallel.sha256" "$out/warm.sha256"; fi
