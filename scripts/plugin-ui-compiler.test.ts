// The packaged plugin UI compiler works away from a checkout, with the programs beside it.
// Needs HEXU_PASEO_DIR for a real esbuild. Porffor is a stub here: prebuilt-release.test.ts runs the real one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";

const scripts = import.meta.dirname;
const root = mkdtempSync(join(tmpdir(), "hexu-ui-compiler-"));
const runtime = join(root, "release/plugin-runtime");
const script = join(runtime, "build-porffor-plugin-so.mjs");
const entry = join(root, "plugin/index.client.js");
const output = join(root, "out.so");
const stage = () => spawnSync(process.execPath, [join(scripts, "stage-plugin-ui-compiler.ts"), runtime], { encoding: "utf8" });
// No HEXU_PASEO_DIR, and an empty PATH.
const build = (env = {}) =>
  spawnSync(process.execPath, [script, entry, output], { cwd: root, encoding: "utf8", env: { PATH: root, ...env } });

before(() => {
  mkdirSync(runtime, { recursive: true });
  mkdirSync(join(root, "plugin"));
  writeFileSync(join(root, "release/package.json"), '{"type":"module"}');
  // A CommonJS plugin: under "type": "module" its default export would be the whole module.
  writeFileSync(entry, 'Object.defineProperty(exports, "__esModule", { value: true }); exports.default = () => "plugin ran";');
});
after(() => rmSync(root, { recursive: true, force: true }));

test("staging fails without the programs that the compiler runs", () => {
  const result = stage();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /The plugin UI compiler needs .*esbuild/);
  assert.equal(existsSync(script), false);
});

test("the staged compiler bundles with the esbuild and runs the porf of its folder", () => {
  const paseo = resolve(process.env.HEXU_PASEO_DIR!);
  copyFileSync(join(paseo, `node_modules/@esbuild/${process.platform}-${process.arch}/bin/esbuild`), join(runtime, "esbuild"));
  writeFileSync(join(runtime, "porf"), `#!/bin/sh\necho "porf $1 $2" >&2\nexit 73\n`);
  chmodSync(join(runtime, "porf"), 0o755);
  const staged = stage();
  assert.equal(staged.status, 0, staged.stderr);

  const bundle = build({ PORFFOR_BUNDLE_ONLY: "1" });
  assert.equal(bundle.status, 0, bundle.stderr);
  const code = readFileSync(output, "utf8");
  assert.match(code, /plugin ran/);
  assert.doesNotMatch(code, /__toESM\(require_\w+\(\), 1\)/, "the release package.json changed how the plugin is imported");

  const compiled = build();
  assert.equal(compiled.status, 1);
  assert.match(compiled.stderr, /porf c --compress-data/);
  assert.match(compiled.stderr, /Plugin build failed: exit code 73/);
});

test("the package step stages the compiler", () => {
  const recipe = readFileSync(join(scripts, "../mk/release-package.mk"), "utf8");
  assert.ok(recipe.indexOf("stage-plugin-ui-compiler.ts") > 0);
  assert.ok(recipe.indexOf("stage-plugin-ui-compiler.ts") < recipe.indexOf("tar -C"), "before the payload is packed");
});
