import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { waitForGateway } from "./gateway-test-readiness.ts";

test("the packaged UI compiler builds a plugin without a checkout", { timeout: 120_000 }, async () => {
  const root = await mkdtemp("/tmp/hexu-ui-compiler-");
  try {
    const release = join(root, "release");
    const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root };
    execFileSync(resolve(process.env.HEXU_RELEASE_BINARY!), [`--unpack=${release}`], { env, cwd: root, timeout: 20_000 });
    const entry = join(release, "plugins/manager/index.client.tsx");
    const library = join(root, "manager.so");
    const built = spawnSync(process.execPath, [join(release, "plugin-runtime/build-porffor-plugin-so.mjs"), entry, library],
      { cwd: root, encoding: "utf8", env });
    assert.equal(built.status, 0, built.stderr);
    assert.ok((await readFile(library)).includes("paseo_plugin_eval"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("packaged alias plugin starts with the native compiler disabled", { timeout: 90_000 }, async (t) => {
  const artifact = resolve(process.env.HEXU_RELEASE_BINARY!);
  const root = await mkdtemp("/tmp/hexu-prebuilt-");
  const release = join(root, "release");
  const home = join(root, "home");
  const cache = join(root, "native-cache");
  const invoked = join(root, "compiler-invoked");
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    HEXU_HOME: home,
    PASEO_HOME: home,
    TMPDIR: root,
    PASEO_RELAY_ENABLED: "0",
    PASEO_LAN_DISCOVERY: "0",
    PASEO_DICTATION_ENABLED: "0",
    PASEO_VOICE_MODE_ENABLED: "0",
    PASEO_NATIVE_PLUGIN_CACHE: cache,
    HEXU_TEST_COMPILER_MARKER: invoked,
  };
  try {
    await mkdir(home);
    execFileSync(artifact, [`--unpack=${release}`], { env, cwd: root, timeout: 20_000 });
    const runtime = join(release, "plugin-runtime");
    assert.ok((await readdir(join(runtime, "prebuilt"))).some((file) => file.endsWith(".plugin")));
    const compiler = join(runtime, "porf");
    assert.ok(existsSync(compiler));
    await writeFile(compiler, '#!/bin/sh\nprintf "invoked\\n" > "$HEXU_TEST_COMPILER_MARKER"\nexit 73\n');
    await writeFile(join(home, "config.json"), JSON.stringify({
      pluginsEnabled: true,
      plugins: { alias: { source: "directory", path: join(release, "plugins", "alias"), enabled: true } },
    }));

    const child = spawn(join(release, "hexu-server"), ["daemon", "run", "--listen", "127.0.0.1:0"], {
      cwd: root, env, stdio: ["ignore", "ignore", "pipe"],
    });
    const exited = once(child, "exit");
    let output = "";
    let ws: WebSocket | undefined;
    child.stderr.setEncoding("utf8").on("data", (chunk) => { output = (output + chunk).slice(-6000); });
    try {
      const endpoint = await waitForGateway(child, home);
      ws = new WebSocket(`ws://${endpoint}/ws`);
      await once(ws, "open", { signal: AbortSignal.timeout(5_000) });
      const messages = on(ws, "message", { signal: AbortSignal.timeout(15_000) });
      ws.send(JSON.stringify({
        type: "hello", clientId: `prebuilt_${randomUUID()}`, clientType: "cli", protocolVersion: 1,
      }));
      const requestId = randomUUID();
      let loaded = false;
      for await (const [event] of messages) {
        const { message } = JSON.parse(event.data);
        if (message?.type === "status" && message.payload.status === "server_info") {
          ws.send(JSON.stringify({ type: "session", message: { type: "plugin.list.request", requestId } }));
        } else if (message?.type === "plugin.list.response" && message.payload.requestId === requestId) {
          const alias = message.payload.plugins.find(({ id }: { id: string }) => id === "alias");
          assert.equal(alias?.status, "running", JSON.stringify(alias));
          loaded = true;
          break;
        }
      }
      assert.ok(loaded);
      assert.equal(existsSync(invoked), false, "the packaged plugin invoked the native compiler");
      assert.deepEqual(await readdir(cache).catch((error) => {
        if (error.code === "ENOENT") return [];
        throw error;
      }), [], "the packaged plugin wrote to the native compile cache");
    } catch (error) {
      const log = await readFile(join(home, "daemon.log"), "utf8").catch(() => "");
      t.diagnostic(`${output}\n${log.slice(-6000)}`);
      throw error;
    } finally {
      ws?.close();
      child.kill("SIGTERM");
      const kill = setTimeout(() => child.kill("SIGKILL"), 12_000).unref();
      try {
        assert.deepEqual(await exited, [0, null], output);
      } finally {
        clearTimeout(kill);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
