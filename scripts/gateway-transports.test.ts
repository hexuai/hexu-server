import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const backend = resolve(process.env.HEXU_PASEO_DIR!);
const load = createRequire(join(backend, "package.json"));
const { WebSocket } = load("ws");
const fromProtocol = (file: string) =>
  import(pathToFileURL(join(backend, "packages/protocol/dist", file)).href);
const { Tp3UnixSocketAdapter, Tp3ShmRing } = await fromProtocol("turbopaseo-node.js");
const { isTurbopaseoFrame } = await fromProtocol("turbopaseo.js");

async function nextMessage(peer: NodeJS.EventEmitter): Promise<Buffer | string> {
  const [data, binary] = await once(peer, "message", { signal: AbortSignal.timeout(10_000) });
  return binary === undefined || binary ? data : data.toString();
}

async function hello(peer: { send(data: string): void } & NodeJS.EventEmitter, shm = false) {
  const reply = nextMessage(peer);
  peer.send(JSON.stringify({
    type: "hello",
    clientId: `gateway_${randomUUID()}`,
    clientType: "cli",
    protocolVersion: 1,
    capabilities: { turbopaseo: 3, turbopaseo_version: 3, ...(shm ? { tp3_shm: true } : {}) },
  }));
  const info = JSON.parse((await reply).toString()).message.payload;
  assert.equal(info.status, "server_info");
  assert.equal(info.features.turbopaseo, 3);
  return info;
}

async function listWorkspaces(peer: { send(data: string): void } & NodeJS.EventEmitter) {
  const reply = nextMessage(peer);
  peer.send(JSON.stringify({
    type: "session",
    message: { type: "fetch_workspaces_request", requestId: randomUUID() },
  }));
  const data = await reply;
  assert.ok(Buffer.isBuffer(data) && isTurbopaseoFrame(data), "expected a binary TP3 response");
}

test("public WebSocket and delegated Unix and shared-memory TP3 transports", { timeout: 90_000 }, async (t) => {
  const home = await mkdtemp("/tmp/hexu-gateway-");
  const daemonSocket = join(home, "tp3.sock");
  const gateway = join(home, "hexu-server");
  await copyFile(resolve(process.env.HEXU_GATEWAY_BINARY!), gateway);
  const supervisor = join(backend, "packages/server/dist/scripts/supervisor-entrypoint.js");
  await writeFile(join(home, "hexu-paseo-daemon"), [
    "#!/bin/sh",
    'exec "$HEXU_TEST_NODE" "$HEXU_TEST_SUPERVISOR"',
    "",
  ].join("\n"), { mode: 0o700 });
  const child = spawn(gateway, ["daemon", "run", "--listen", "127.0.0.1:0"], {
    cwd: home,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      PASEO_HOME: home,
      HEXU_HOME: home,
      TMPDIR: home,
      HEXU_TEST_NODE: process.execPath,
      HEXU_TEST_SUPERVISOR: supervisor,
      PASEO_RELAY_ENABLED: "0",
      PASEO_WEB_UI_ENABLED: "0",
      PASEO_LAN_DISCOVERY: "0",
      PASEO_DICTATION_ENABLED: "0",
      PASEO_VOICE_MODE_ENABLED: "0",
      PASEO_TP3_NATIVE_PATH: process.env.PASEO_TP3_NATIVE_PATH,
      PASEO_TP3_UNIX_SOCKET: daemonSocket,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-6000); });
  const peers: Array<{ terminate(): void }> = [];
  try {
    const signal = AbortSignal.timeout(45_000);
    let endpoint: string | undefined;
    while (!endpoint) {
      assert.equal(child.exitCode, null, stderr);
      endpoint = /Listening on (127\.0\.0\.1:\d+) \(PID/.exec(stderr)?.[1];
      if (!endpoint) await delay(50, undefined, { signal });
    }
    assert.ok(Number(endpoint.split(":")[1]) > 1024 && !endpoint.endsWith(":6767"));

    const ws = new WebSocket(`ws://${endpoint}/ws`);
    peers.push(ws);
    await once(ws, "open", { signal: AbortSignal.timeout(10_000) });
    const publicInfo = await hello(ws);
    assert.equal(publicInfo.tp3Shm, undefined);
    await listWorkspaces(ws);

    const openUnix = async () => {
      const raw = connect(daemonSocket);
      const unix = new Tp3UnixSocketAdapter(raw);
      unix.on("error", () => {});
      peers.push(unix);
      await once(raw, "connect", { signal: AbortSignal.timeout(10_000) });
      return unix;
    };
    const unix = await openUnix();
    assert.equal((await hello(unix)).serverId, publicInfo.serverId);
    await listWorkspaces(unix);

    const handoff = await openUnix();
    const shmInfo = await hello(handoff, true);
    assert.equal(shmInfo.serverId, publicInfo.serverId);
    assert.ok(shmInfo.tp3Shm?.path?.startsWith(`${home}/tp3-shm-`));
    const ring = new Tp3ShmRing({ path: shmInfo.tp3Shm.path, role: "client" });
    peers.push(ring);
    await listWorkspaces(ring);
  } catch (error) {
    const log = await readFile(join(home, "daemon.log"), "utf8").catch(() => "");
    t.diagnostic(`${stderr}\n${log.slice(-6000)}`);
    throw error;
  } finally {
    for (const peer of peers.reverse()) peer.terminate();
    child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), 12_000).unref();
    try {
      assert.deepEqual(await exited, [0, null], stderr);
    } finally {
      clearTimeout(kill);
      await rm(home, { recursive: true, force: true });
    }
  }
});
