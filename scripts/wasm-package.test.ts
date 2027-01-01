import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { stageBundledPlugins } from "./stage-bundled-plugins.ts";
import { precompileBundledPlugins, precompileBundledServerPlugins } from "./precompile-bundled-plugins.ts";

test("stage and run both Alias roles without calling a native plugin compiler", { timeout: 15000 }, async (t) => {
  const release = mkdtempSync(join(tmpdir(), "wasm-release-"));
  t.after(() => rmSync(release, { recursive: true, force: true }));
  const source = resolve(process.env.HEXU_WASM_PLUGINS!);
  const dest = join(release, "plugins");
  stageBundledPlugins(source, dest);
  const dir = join(dest, "alias");
  const manifest = JSON.parse(readFileSync(join(dir, "paseo-plugin.json"), "utf8"));
  assert.equal(manifest.id, "alias");
  assert.equal(manifest.wasm.ui, manifest.wasm.server);
  assert.deepEqual(readdirSync(dir).filter((f) => /\.[cm]?[jt]sx?$/.test(f)), []);
  mkdirSync(join(release, "plugin-runtime"));
  writeFileSync(join(release, "plugin-runtime", "revision"), "v1");
  const fail = (): never => { throw new Error("Unexpected plugin compilation"); };
  assert.deepEqual(await precompileBundledPlugins(release, fail), []);
  assert.deepEqual(await precompileBundledServerPlugins(release, { bundleServer: fail, compileServer: fail }), []);
  const dirty = new Map();
  await precompileBundledPlugins(release, fail, undefined, { dirty });
  await precompileBundledServerPlugins(release, { bundleServer: fail, compileServer: fail, dirty });
  assert.equal(dirty.size, 0);
  assert.deepEqual(await precompileBundledPlugins(release, fail, undefined, { requireCacheHit: true }), []);
  assert.deepEqual(await precompileBundledServerPlugins(release, {
    bundleServer: fail, compileServer: fail, requireCacheHit: true,
  }), []);

  const native = join(process.env.HEXU_PASEO_DIR!, "packages/server/src/server/plugins/wasm-native.ts");
  const { spawnWasmHelper } = await import(pathToFileURL(native).href);
  const helper = spawnWasmHelper(resolve(process.env.CARGO_TARGET_DIR || "target", "debug"));
  t.after(() => { helper.child.kill(); });
  const binary = readFileSync(join(dir, manifest.wasm.server)).toString("base64");
  async function call(method: string, input: unknown, module?: string) {
    const reply = once(helper.child, "message");
    helper.send({ module, state: "[]", request: JSON.stringify({ method, input }) }, fail);
    const [message] = await reply;
    assert.equal(message.error, undefined);
    return JSON.parse(message.response).output;
  }
  const discovery = await call("hexu.manifest", {}, binary);
  assert.deepEqual(discovery.stringMap, { id: "aliases", watch: "alias.watch" });
  const expanded = await call("alias.expand", { aliases: { a: "/gm {args}", gm: "hello" }, name: "a", args: "🌎" });
  assert.deepEqual(expanded, { kind: "prompt", text: "hello 🌎" });
  const prompt = "Review the source. ".repeat(27_500);
  assert.deepEqual(await call("alias.expand", { aliases: { review: prompt }, name: "review", args: "all" }), {
    kind: "prompt", text: prompt + " all",
  });
});
