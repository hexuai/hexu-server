/**
 * End-to-end compatibility check for standard Paseo clients connecting to a native
 * Porffor `hexu-server` daemon in an isolated PASEO_HOME:
 *
 * 1. Stock `@getpaseo/client` direct JSON WebSocket (without the `hexu` subprotocol)
 * 2. Stock Node `paseo` CLI (`packages/cli/bin/paseo`) against the running native daemon
 * 3. Paseo mobile client (`DaemonClient`, `clientType: "mobile"`, `supportsDrain: false`)
 *    over an in-process relay using Noise_NK protected E2EE and standard JSON protocol
 * 4. Multi-chunk (> 64 KiB) protected E2EE round-trip and low-order Curve25519 key rejection
 * 5. Legacy E2EE enforcement (rejected by default) and opt-out compatibility
 */

import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  closeSync, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import type { SecurityMode, Transport } from "../../hexu-paseo/packages/relay/dist/e2ee.js";
import type { RawData, WebSocket as WsSocket } from "../../hexu-paseo/node_modules/@types/ws/index.js";

const IS_WIN = process.platform === "win32";
const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function resolvePaseoDir(): string {
  if (existsSync(path.resolve("packages/client/dist/index.js"))) {
    return process.cwd();
  }
  return path.resolve(process.env.HEXU_PASEO_DIR || path.join(REPO_ROOT, "../hexu-paseo"));
}

interface LoadedDeps {
  createPaseoApi: typeof import("../../hexu-paseo/packages/client/dist/index.js").createPaseoApi;
  DaemonClient: typeof import("../../hexu-paseo/packages/client/dist/daemon-client.js").DaemonClient;
  createHostClient: typeof import("../../hexu-paseo/packages/client/dist/node/index.js").createHostClient;
  buildRelayWebSocketUrl: typeof import("../../hexu-paseo/packages/protocol/dist/daemon-endpoints.js").buildRelayWebSocketUrl;
  createClientChannel: typeof import("../../hexu-paseo/packages/relay/dist/e2ee.js").createClientChannel;
  openClientSecureChannel: typeof import("../../hexu-paseo/packages/relay/dist/e2ee.js").openClientSecureChannel;
  PROTECTED_MODE_REQUIRED_CLOSE_CODE: number;
  WebSocket: typeof import("../../hexu-paseo/node_modules/@types/ws/index.js").WebSocket;
  WebSocketServer: typeof import("../../hexu-paseo/node_modules/@types/ws/index.js").WebSocketServer;
}

async function loadPaseoDeps(): Promise<LoadedDeps> {
  const paseoDir = resolvePaseoDir();
  const fromPaseo = (rel: string) => import(pathToFileURL(path.join(paseoDir, rel)).href);
  const [clientMod, daemonClientMod, clientNodeMod, endpointsMod, e2eeMod] = await Promise.all([
    fromPaseo("packages/client/dist/index.js"),
    fromPaseo("packages/client/dist/daemon-client.js"),
    fromPaseo("packages/client/dist/node/index.js"),
    fromPaseo("packages/protocol/dist/daemon-endpoints.js"),
    fromPaseo("packages/relay/dist/e2ee.js"),
  ]);
  const paseoRequire = createRequire(path.join(paseoDir, "package.json"));
  const wsMod = paseoRequire("ws") as {
    WebSocket: LoadedDeps["WebSocket"];
    WebSocketServer: LoadedDeps["WebSocketServer"];
  };
  return {
    createPaseoApi: clientMod.createPaseoApi,
    DaemonClient: daemonClientMod.DaemonClient,
    createHostClient: clientNodeMod.createHostClient,
    buildRelayWebSocketUrl: endpointsMod.buildRelayWebSocketUrl,
    createClientChannel: e2eeMod.createClientChannel,
    openClientSecureChannel: e2eeMod.openClientSecureChannel,
    PROTECTED_MODE_REQUIRED_CLOSE_CODE: e2eeMod.PROTECTED_MODE_REQUIRED_CLOSE_CODE,
    WebSocket: wsMod.WebSocket,
    WebSocketServer: wsMod.WebSocketServer,
  };
}

interface RelayBridge {
  port: number;
  waitForDaemonControl: (timeoutMs?: number) => Promise<void>;
  close: () => Promise<void>;
}

function toRelaySendable(data: RawData, isBinary: boolean): string | Buffer {
  const buf = Array.isArray(data)
    ? Buffer.concat(data)
    : data instanceof ArrayBuffer
      ? Buffer.from(data)
      : Buffer.from(data);
  return isBinary ? buf : buf.toString("utf8");
}

function toValidCloseCode(code: number): number {
  if (code === 1000 || (code >= 1007 && code <= 1011) || (code >= 3000 && code <= 4999)) {
    return code;
  }
  return 1000;
}

/**
 * Minimal in-process relay implementing the standard Paseo relay control and data
 * WebSocket protocol (no `X-Turbopaseo-Protocol`, matching `relay.paseo.sh`).
 */
async function startLocalRelayBridge(deps: LoadedDeps): Promise<RelayBridge> {
  const { WebSocket, WebSocketServer } = deps;
  const server = http.createServer();
  const wss = new WebSocketServer({ server, path: "/ws" });

  let controlWs: WsSocket | null = null;
  let nextConnectionId = 0;
  const controlWaiters: Array<() => void> = [];
  const sessions = new Map<
    string,
    {
      clientWs: WsSocket;
      daemonWs: WsSocket | null;
      pendingToDaemon: Array<{ data: string | Buffer; isBinary: boolean }>;
    }
  >();

  wss.on("connection", (ws, req) => {
    const url = new URL(req.url ?? "/ws", "http://127.0.0.1");
    const role = url.searchParams.get("role");
    const connectionId = url.searchParams.get("connectionId");

    if (role === "server" && !connectionId) {
      controlWs = ws;
      ws.send(JSON.stringify({ type: "sync", connectionIds: [] }));
      for (const resolve of controlWaiters.splice(0)) resolve();

      ws.on("message", (raw) => {
        try {
          const parsed = JSON.parse(toRelaySendable(raw, false) as string) as { type?: string };
          if (parsed.type === "ping" && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "pong" }));
          }
        } catch {
          // ignore malformed control messages
        }
      });
      ws.on("close", () => {
        if (controlWs === ws) controlWs = null;
      });
      return;
    }

    if (role === "client") {
      if (!controlWs || controlWs.readyState !== WebSocket.OPEN) {
        ws.close(1013, "daemon offline");
        return;
      }
      const cid = String(++nextConnectionId);
      const session = {
        clientWs: ws,
        daemonWs: null as WsSocket | null,
        pendingToDaemon: [] as Array<{ data: string | Buffer; isBinary: boolean }>,
      };
      sessions.set(cid, session);
      controlWs.send(JSON.stringify({ type: "connected", connectionId: cid }));

      ws.on("message", (raw, isBinary) => {
        const payload = toRelaySendable(raw, isBinary);
        if (session.daemonWs && session.daemonWs.readyState === WebSocket.OPEN) {
          session.daemonWs.send(payload, { binary: isBinary });
        } else {
          session.pendingToDaemon.push({ data: payload, isBinary });
        }
      });
      ws.on("close", (code, reason) => {
        sessions.delete(cid);
        if (session.daemonWs && session.daemonWs.readyState === WebSocket.OPEN) {
          session.daemonWs.close(toValidCloseCode(code), reason.toString("utf8"));
        }
        if (controlWs && controlWs.readyState === WebSocket.OPEN) {
          controlWs.send(JSON.stringify({ type: "disconnected", connectionId: cid }));
        }
      });
      return;
    }

    if (role === "server" && connectionId) {
      const session = sessions.get(connectionId);
      if (!session || session.clientWs.readyState !== WebSocket.OPEN) {
        ws.close(1000, "client gone");
        return;
      }
      session.daemonWs = ws;
      for (const queued of session.pendingToDaemon.splice(0)) {
        ws.send(queued.data, { binary: queued.isBinary });
      }
      ws.on("message", (raw, isBinary) => {
        if (session.clientWs.readyState === WebSocket.OPEN) {
          session.clientWs.send(toRelaySendable(raw, isBinary), { binary: isBinary });
        }
      });
      ws.on("close", (code, reason) => {
        sessions.delete(connectionId);
        if (session.clientWs.readyState === WebSocket.OPEN) {
          session.clientWs.close(toValidCloseCode(code), reason.toString("utf8"));
        }
      });
      return;
    }

    ws.close(1008, "invalid relay role");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    async waitForDaemonControl(timeoutMs = 20_000): Promise<void> {
      if (controlWs && controlWs.readyState === WebSocket.OPEN) return;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Daemon did not connect to local relay within ${timeoutMs}ms`));
        }, timeoutMs);
        controlWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
    async close(): Promise<void> {
      for (const ws of wss.clients) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function createIsolatedEnv(home: string): Record<string, string> {
  const keep = [
    "PATH",
    "LD_LIBRARY_PATH",
    "DYLD_LIBRARY_PATH",
    ...(IS_WIN
      ? [
          "SYSTEMROOT",
          "WINDIR",
          "COMSPEC",
          "TEMP",
          "TMP",
          "PATHEXT",
          "PROGRAMDATA",
          "LOCALAPPDATA",
          "APPDATA",
        ]
      : []),
  ];
  const env: Record<string, string> = {};
  for (const key of keep) {
    if (process.env[key] !== undefined) env[key] = process.env[key] as string;
  }
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    PASEO_HOME: home,
    PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD: "0",
    PASEO_DICTATION_ENABLED: "0",
    PASEO_VOICE_MODE_ENABLED: "0",
    NO_COLOR: "1",
    TERM: "dumb",
  };
}

function runCli(
  executable: string,
  args: string[],
  env: Record<string, string>,
  cwd: string,
  timeout = 30_000,
): string {
  return execFileSync(executable, args, {
    env,
    cwd,
    encoding: "utf8",
    timeout,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function wrapWsTransport(ws: WsSocket): Transport {
  const transport: Transport = {
    send: (data) => {
      if (typeof data === "string") {
        ws.send(data);
      } else if (ArrayBuffer.isView(data)) {
        ws.send(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
      } else {
        ws.send(Buffer.from(data));
      }
    },
    close: (code, reason) => ws.close(code, reason),
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  ws.on("message", (raw, isBinary) => {
    const buf = Array.isArray(raw)
      ? Buffer.concat(raw)
      : raw instanceof ArrayBuffer
        ? Buffer.from(raw)
        : Buffer.from(raw);
    if (isBinary) {
      transport.onmessage?.({
        data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
        isBinary: true,
      });
    } else {
      transport.onmessage?.({ data: buf.toString("utf8"), isBinary: false });
    }
  });
  ws.on("close", (code, reason) => transport.onclose?.(code, reason.toString("utf8")));
  ws.on("error", (err) => transport.onerror?.(err));
  return transport;
}

async function openRawWebSocket(
  deps: LoadedDeps,
  url: string,
  timeoutMs = 15_000,
): Promise<WsSocket> {
  const ws = new deps.WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`WebSocket open timed out for ${url}`));
    }, timeoutMs);
    ws.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  return ws;
}

async function waitForDaemonReady(
  processRef: ChildProcess,
  logPath: string,
  timeoutMs = 90_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(logPath) && readFileSync(logPath, "utf8").includes("Listening on ")) {
      return;
    }
    if (processRef.exitCode !== null) {
      throw new Error(`Daemon exited before readiness (${processRef.exitCode})`);
    }
    await delay(200);
  }
  throw new Error(`Daemon did not report readiness within ${timeoutMs}ms`);
}

// Use the Node event interface. The ws DOM overloads accept a narrower set of event names.
type MobileSocket = Pick<WsSocket, "readyState" | "send" | "close" | "on" | "off" | "binaryType" | "bufferedAmount">;

function createMobileWebSocketFactory(deps: LoadedDeps) {
  // Mirrors React Native's nativeWebSocketFactory (`supportsDrain: false`) using Node `ws`.
  const factory = (
    url: string,
    options?: { headers?: Record<string, string>; protocols?: string[] },
  ): MobileSocket => {
    const wsOptions = options?.headers ? { headers: options.headers } : undefined;
    return options?.protocols !== undefined
      ? new deps.WebSocket(url, options.protocols, wsOptions)
      : new deps.WebSocket(url, wsOptions);
  };
  factory.supportsDrain = false;
  return factory;
}

async function checkDirectJsonNegotiation(deps: LoadedDeps, listen: string): Promise<void> {
  const ws = await openRawWebSocket(deps, `ws://${listen}/ws`);
  try {
    assert.equal(
      ws.protocol,
      "",
      `Standard Paseo client should not negotiate hexu subprotocol, got "${ws.protocol}"`,
    );
  } finally {
    ws.close(1000);
  }
}

async function checkLowOrderCurve25519Rejected(deps: LoadedDeps, relayUrl: string): Promise<void> {
  const ws = await openRawWebSocket(deps, relayUrl);
  // Little-endian encoding of Curve25519 prime minus 1 (P - 1 = 2^255 - 20), a low-order point.
  const lowOrderBytes = new Uint8Array(32).fill(0xff);
  lowOrderBytes[0] = 0xec;
  lowOrderBytes[31] = 0x7f;

  const closeCode = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error("Daemon did not reject low-order Curve25519 public key"));
    }, 10_000);
    ws.once("close", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.send(
      JSON.stringify({
        type: "e2ee_hello",
        v: 2,
        e: Buffer.from(lowOrderBytes).toString("base64"),
      }),
    );
  });

  assert.equal(
    closeCode,
    1011,
    `Expected low-order Curve25519 key to close with 1011, got ${closeCode}`,
  );
}

async function checkMultiChunkProtectedRoundTrip(
  deps: LoadedDeps,
  relayUrl: string,
  daemonPublicKeyB64: string,
): Promise<void> {
  const ws = await openRawWebSocket(deps, relayUrl);
  const transport = wrapWsTransport(ws);
  const received: Array<Record<string, unknown>> = [];
  const waiters: Array<{
    pred: (msg: Record<string, unknown>) => boolean;
    resolve: (msg: Record<string, unknown>) => void;
  }> = [];

  const waitFor = (pred: (msg: Record<string, unknown>) => boolean, label: string) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const existing = received.find(pred);
      if (existing) {
        resolve(existing);
        return;
      }
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 15_000);
      waiters.push({
        pred,
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
    });

  try {
    let channelRef: Awaited<ReturnType<LoadedDeps["openClientSecureChannel"]>> | null = null;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for multi-chunk protected channel open")),
        15_000,
      );
      deps
        .openClientSecureChannel(transport, {
          daemonPublicKeyB64,
          minimumMode: "protected",
          events: {
            onopen: () => {
              clearTimeout(timer);
              resolve();
            },
            onmessage: (data) => {
              if (typeof data !== "string") return;
              const parsed = JSON.parse(data) as Record<string, unknown>;
              received.push(parsed);
              for (let i = waiters.length - 1; i >= 0; i--) {
                if (waiters[i].pred(parsed)) {
                  const [{ resolve: resolveMsg }] = waiters.splice(i, 1);
                  resolveMsg(parsed);
                }
              }
            },
            onclose: (code, reason) => {
              clearTimeout(timer);
              reject(new Error(`Protected channel closed before open (${code}: ${reason})`));
            },
            onerror: (err) => {
              clearTimeout(timer);
              reject(err);
            },
          },
        })
        .then((ch) => {
          channelRef = ch;
        }, reject);
    });
    assert.ok(channelRef, "Protected channel was not initialized");
    const channel = channelRef as Awaited<ReturnType<LoadedDeps["openClientSecureChannel"]>>;
    assert.equal(channel.securityMode(), "protected");

    // Trailing JSON whitespace expands the frame past the 64 KiB single-chunk Noise limit.
    const paddedHello =
      JSON.stringify({
        type: "hello",
        clientId: "porffor-mobile-multichunk",
        clientType: "mobile",
        protocolVersion: 1,
        clientInfo: { name: "Paseo Mobile MultiChunk", platform: "ios" },
      }) + " ".repeat(70_000);
    assert.ok(Buffer.byteLength(paddedHello, "utf8") > 70_000);

    await channel.send(paddedHello);
    const serverInfo = await waitFor(
      (msg) =>
        msg.type === "session" &&
        typeof msg.message === "object" &&
        msg.message !== null &&
        (msg.message as { type?: string }).type === "status" &&
        (msg.message as { payload?: { status?: string } }).payload?.status === "server_info",
      "server_info after multi-chunk hello",
    );
    const payload = (serverInfo.message as { payload?: { features?: Record<string, unknown> } })
      .payload;
    assert.equal(payload?.features?.relayProtectedSecurity, true);
    channel.close(1000, "done");
  } finally {
    if (ws.readyState === deps.WebSocket.OPEN || ws.readyState === deps.WebSocket.CONNECTING) {
      ws.close(1000);
    }
  }
}

async function checkLegacyE2eeRejectedByDefault(
  deps: LoadedDeps,
  relayUrl: string,
  daemonPublicKeyB64: string,
): Promise<void> {
  const ws = await openRawWebSocket(deps, relayUrl);
  const transport = wrapWsTransport(ws);
  try {
    const closeCode = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error("Daemon did not reject legacy E2EE while protected mode is required"));
      }, 10_000);
      void deps
        .createClientChannel(transport, daemonPublicKeyB64, {
          onopen: () => {
            clearTimeout(timer);
            reject(new Error("Legacy E2EE unexpectedly opened while protected mode is required"));
          },
          onclose: (code) => {
            clearTimeout(timer);
            resolve(code);
          },
          onerror: () => {
            // followed by onclose with the rejection close code
          },
        })
        .catch((err) => {
          clearTimeout(timer);
          reject(err);
        });
    });
    assert.equal(
      closeCode,
      deps.PROTECTED_MODE_REQUIRED_CLOSE_CODE,
      `Expected legacy E2EE rejection code ${deps.PROTECTED_MODE_REQUIRED_CLOSE_CODE}, got ${closeCode}`,
    );
  } finally {
    if (ws.readyState === deps.WebSocket.OPEN || ws.readyState === deps.WebSocket.CONNECTING) {
      ws.close(1000);
    }
  }
}

async function checkLegacyE2eeWhenAllowed(
  deps: LoadedDeps,
  relayUrl: string,
  daemonPublicKeyB64: string,
): Promise<void> {
  const ws = await openRawWebSocket(deps, relayUrl);
  const transport = wrapWsTransport(ws);
  try {
    const serverInfo = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error("Timed out waiting for legacy E2EE server_info"));
      }, 15_000);
      let channel: Awaited<ReturnType<LoadedDeps["createClientChannel"]>> | null = null;
      let helloSent = false;
      const sendHelloOnce = () => {
        if (helloSent || !channel) return;
        helloSent = true;
        void channel.send(
          JSON.stringify({
            type: "hello",
            clientId: "porffor-legacy-e2ee-test",
            clientType: "mobile",
            protocolVersion: 1,
          }),
        );
      };
      void deps
        .createClientChannel(transport, daemonPublicKeyB64, {
          onopen: sendHelloOnce,
          onmessage: (data) => {
            if (typeof data !== "string") return;
            const parsed = JSON.parse(data) as Record<string, unknown>;
            if (
              parsed.type === "session" &&
              typeof parsed.message === "object" &&
              parsed.message !== null &&
              (parsed.message as { type?: string }).type === "status" &&
              (parsed.message as { payload?: { status?: string } }).payload?.status ===
                "server_info"
            ) {
              clearTimeout(timer);
              resolve(parsed);
            }
          },
          onclose: (code, reason) => {
            clearTimeout(timer);
            reject(new Error(`Legacy E2EE closed unexpectedly (${code}: ${reason})`));
          },
          onerror: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        })
        .then(
          (ch) => {
            channel = ch;
            if (ch.isOpen()) sendHelloOnce();
          },
          (err) => {
            clearTimeout(timer);
            reject(err);
          },
        );
    });
    assert.equal(serverInfo.type, "session");
  } finally {
    if (ws.readyState === deps.WebSocket.OPEN || ws.readyState === deps.WebSocket.CONNECTING) {
      ws.close(1000);
    }
  }
}

type Pairing = import("../../hexu-paseo/packages/protocol/dist/connection-offer.js").ConnectionOffer;

async function checkMobileWorkspaces(
  deps: LoadedDeps,
  pairing: Pairing,
  ids: Set<string>,
  create?: () => string,
) {
  const url = deps.buildRelayWebSocketUrl({
    endpoint: pairing.relay.endpoint,
    useTls: pairing.relay.useTls ?? true,
    role: "client",
    serverId: pairing.v === 3 ? pairing.relay.routeId : pairing.serverId,
  });
  let protectedMode = false;
  const phone = new deps.DaemonClient({
    url,
    clientId: "switch-mobile",
    clientType: "mobile",
    clientInfo: { name: "Switch test", platform: "ios", appKind: "mobile" },
    webSocketFactory: createMobileWebSocketFactory(deps),
    reconnect: { enabled: false },
    livenessHeartbeat: false,
    e2ee: {
      enabled: true,
      minimumMode: "protected",
      onSecurityMode(mode) {
        protectedMode = mode === "protected";
      },
      daemonPublicKeyB64: pairing.daemonPublicKeyB64,
    },
  });
  try {
    await phone.connect();
    assert.ok(protectedMode, "Mobile connection did not negotiate protected mode");
    assert.equal(phone.getLastServerInfoMessage()?.serverId, pairing.serverId);
    const api = deps.createPaseoApi(phone);
    const checkIds = async () => {
      const { entries } = await api.workspaces.list();
      assert.equal(entries.length, ids.size);
      assert.deepEqual(new Set(entries.map((workspace) => workspace.id)), ids);
    };
    await checkIds();
    if (create) {
      const id = create();
      assert.ok(id && !ids.has(id), "Expected a new workspace ID");
      ids.add(id);
      await checkIds();
    }
  } finally {
    await phone.close();
  }
}

// Keep the first pairing throughout the round trip. Re-pairing on a later start
// would hide changes to the daemon identity that strand existing phones.
async function checkSwitch(deps: LoadedDeps, first: string, second: string): Promise<void> {
  const paseoDir = resolvePaseoDir();
  const protocol: typeof import("../../hexu-paseo/packages/protocol/dist/connection-offer.js") = await import(
    pathToFileURL(path.join(paseoDir, "packages/protocol/dist/connection-offer.js")).href
  );
  const stock = path.join(paseoDir, "packages/cli/bin/paseo");
  const relay = await startLocalRelayBridge(deps);
  const home = mkdtempSync(path.join(tmpdir(), "paseo-switch-"));
  const endpoint = `127.0.0.1:${relay.port}`;
  const env = {
    ...createIsolatedEnv(home),
    HEXU_HOME: path.join(home, "hexu"),
    XDG_RUNTIME_DIR: home,
    PASEO_LISTEN: "127.0.0.1:0",
    PASEO_RELAY_ENDPOINT: endpoint,
    PASEO_RELAY_PUBLIC_ENDPOINT: endpoint,
    PASEO_RELAY_USE_TLS: "false",
    PASEO_RELAY_PUBLIC_USE_TLS: "false",
  };
  const ids = new Set<string>();
  let pairing: Pairing | null = null;
  let database: number | undefined;
  try {
    const config = {
      daemon: {
        listen: env.PASEO_LISTEN,
        relay: { enabled: true, endpoint, useTls: false, requireProtectedSecurity: true },
      },
    };
    writeFileSync(path.join(home, "config.json"), JSON.stringify(config), { mode: 0o600 });

    for (const [index, executable] of [first, second, first].entries()) {
      const label = executable === stock ? "upstream" : "managed";
      const log = path.join(home, `startup-${index}.log`);
      const fd = openSync(log, "w", 0o600);
      const daemon = spawn(executable, ["daemon", "run", "--home", home], {
        env,
        cwd: home,
        detached: true,
        stdio: ["ignore", fd, fd],
      });
      closeSync(fd);
      const exited = new Promise<number | null>((resolve, reject) => {
        daemon.once("exit", resolve);
        daemon.once("error", reject);
      });
      try {
        await Promise.race([
          waitForDaemonReady(daemon, log),
          exited.then((code) => {
            throw new Error(`${label} exited during startup (${code})`);
          }),
        ]);
        await relay.waitForDaemonControl();
        const status = JSON.parse(
          runCli(stock, ["daemon", "status", "--home", home, "--json"], env, home),
        );
        assert.equal(status.connectedDaemon, "reachable");
        assert.match(status.listen, /^127\.0\.0\.1:[1-9]\d*$/);
        assert.notEqual(status.listen, "127.0.0.1:6767");
        if (!pairing) {
          const offer = JSON.parse(runCli(stock, ["pair", "--home", home, "--json"], env, home));
          pairing = protocol.parseConnectionOfferFromUrl(offer.url);
          assert.ok(pairing, "Missing pairing offer");
          assert.equal(pairing.relay.endpoint, endpoint);
          assert.equal(pairing.relay.useTls, false);
        }
        const create = () => {
          const repo = path.join(home, label);
          runCli("git", ["init", "-q", repo], env, home);
          const identity = ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid"];
          runCli("git", ["-C", repo, ...identity, "commit", "--allow-empty", "-qm", "seed"], env, home);
          const target = ["--host", `ws://${status.listen}/ws`, "--isolation", "local", "--path", repo];
          const args = ["workspace", "create", ...target, "--title", label, "--json"];
          return JSON.parse(runCli(stock, args, env, home)).workspaceId as string;
        };
        await checkMobileWorkspaces(deps, pairing, ids, index < 2 ? create : undefined);
        runCli(executable, ["daemon", "stop", "--home", home], env, home);
        assert.equal(
          await Promise.race([exited, delay(20_000, -1, { ref: false })]),
          0,
          "Unclean shutdown",
        );
        const db = statSync(path.join(home, "paseo.db"));
        assert.ok(db.size > 0);
        database ??= db.ino;
        assert.equal(db.ino, database, "Replaced the shared database");
        console.log(`${label} passed with the original pairing and ${ids.size} workspace(s)`);
      } finally {
        if (daemon.exitCode === null && daemon.signalCode === null && daemon.pid) {
          daemon.kill("SIGTERM");
          if ((await Promise.race([exited, delay(5000, -1, { ref: false })])) === -1) {
            process.kill(-daemon.pid, "SIGKILL");
            await exited;
          }
        }
      }
    }
  } finally {
    await relay.close();
    rmSync(home, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const switching = process.argv[2] === "--switch";
  const binaryArg = process.argv[switching ? 3 : 2];
  if (!binaryArg) {
    throw new Error("Usage: porffor-standard-client-check.ts [--switch] <path-to-hexu-server>");
  }
  const candidate = path.resolve(binaryArg);
  const stockCliBin = path.resolve("packages/cli/bin/paseo");
  assert.ok(existsSync(candidate), `Candidate binary not found: ${candidate}`);
  assert.ok(existsSync(stockCliBin), `Stock Paseo CLI not found: ${stockCliBin}`);

  const deps = await loadPaseoDeps();
  if (switching) {
    assert(!IS_WIN, "The switch check needs Unix process groups");
    assert.notEqual(realpathSync(stockCliBin), realpathSync(candidate), "Expected two different builds");
    await checkSwitch(deps, stockCliBin, candidate);
    await checkSwitch(deps, candidate, stockCliBin);
    return;
  }
  const home = mkdtempSync(path.join(tmpdir(), "paseo-standard-client-"));
  const env = createIsolatedEnv(home);
  const relay = await startLocalRelayBridge(deps);
  const startupLog = path.join(home, "startup.log");

  let daemonProc: ChildProcess | null = null;
  try {
    runCli(candidate, ["daemon", "config", "set", "daemon.listen", "127.0.0.1:0"], env, home);
    runCli(candidate, ["daemon", "config", "set", "daemon.relay.enabled", "true"], env, home);
    runCli(
      candidate,
      ["daemon", "config", "set", "daemon.relay.endpoint", `127.0.0.1:${relay.port}`],
      env,
      home,
    );
    runCli(candidate, ["daemon", "config", "set", "daemon.relay.useTls", "false"], env, home);
    runCli(
      candidate,
      ["daemon", "config", "set", "daemon.relay.requireProtectedSecurity", "true"],
      env,
      home,
    );

    const logFd = openSync(startupLog, "w");
    daemonProc = spawn(candidate, ["daemon", "run"], {
      env,
      cwd: home,
      detached: !IS_WIN,
      stdio: ["ignore", logFd, logFd],
    });
    closeSync(logFd);

    await waitForDaemonReady(daemonProc, startupLog);
    const status = JSON.parse(runCli(candidate, ["--json", "daemon", "status"], env, home)) as {
      connectedDaemon?: string;
      listen?: string;
      workerPid?: number;
    };
    assert.equal(status.connectedDaemon, "reachable");
    assert.ok(status.listen, "Daemon status omitted listen address");
    const listen = status.listen;

    // 1. Direct JSON WebSocket check + stock @getpaseo/client SDK (standard Paseo protocol, no TP3).
    await checkDirectJsonNegotiation(deps, listen);
    const directClient = deps.createHostClient(`ws://${listen}/ws`, {
      clientId: "porffor-stock-sdk-test",
      clientType: "cli",
      reconnect: { enabled: false },
      livenessHeartbeat: false,
    });
    let serverId = "";
    try {
      await directClient.connect();
      const info = directClient.getLastServerInfoMessage();
      assert.ok(info?.serverId, "Direct @getpaseo/client did not receive serverId in server_info");
      assert.equal(
        info?.features?.relayProtectedSecurity,
        true,
        "Daemon did not advertise features.relayProtectedSecurity",
      );
      serverId = info.serverId;

      const directApi = deps.createPaseoApi(directClient);
      const [workspaces, agents, config] = await Promise.all([
        directApi.workspaces.list(),
        directApi.agents.list(),
        directApi.config.get(),
      ]);
      assert.ok(Array.isArray(workspaces.entries), "workspaces.list returned invalid payload");
      assert.ok(Array.isArray(agents.entries), "agents.list returned invalid payload");
      assert.ok(config, "config.get returned empty payload");
    } finally {
      await directClient.close();
    }
    console.log("1. Stock @getpaseo/client direct JSON WebSocket passed");

    // 2. Stock Node Paseo CLI talking to the running native Porffor daemon.
    const stockStatus = JSON.parse(
      runCli(process.execPath, [stockCliBin, "--json", "daemon", "status"], env, home),
    ) as { connectedDaemon?: string; listen?: string };
    assert.equal(stockStatus.connectedDaemon, "reachable");
    assert.equal(stockStatus.listen, listen);
    const stockAgents = JSON.parse(
      runCli(process.execPath, [stockCliBin, "--json", "ls"], env, home),
    ) as unknown[];
    assert.deepEqual(stockAgents, []);
    console.log("2. Stock Node paseo CLI against native Porffor daemon passed");

    // 3. Paseo mobile client over relay with protected Noise_NK E2EE and normal Paseo JSON protocol.
    await relay.waitForDaemonControl();
    const keypair = JSON.parse(
      readFileSync(path.join(home, "daemon-keypair.json"), "utf8"),
    ) as { v: number; publicKeyB64: string };
    assert.equal(keypair.v, 2);
    assert.ok(keypair.publicKeyB64.length > 0);
    const daemonPublicKeyB64 = keypair.publicKeyB64;

    const relayUrl = deps.buildRelayWebSocketUrl({
      endpoint: `127.0.0.1:${relay.port}`,
      useTls: false,
      serverId,
      role: "client",
    });

    let negotiatedMode: SecurityMode | null = null;
    const mobileClient = new deps.DaemonClient({
      url: relayUrl,
      clientId: "porffor-mobile-e2ee-test",
      clientType: "mobile",
      clientInfo: {
        name: "Paseo Mobile Check",
        platform: "ios",
        appKind: "mobile",
        deviceModel: "iPhone",
      },
      webSocketFactory: createMobileWebSocketFactory(deps),
      reconnect: { enabled: false },
      livenessHeartbeat: false,
      e2ee: {
        enabled: true,
        daemonPublicKeyB64,
        minimumMode: "protected",
        onSecurityMode: (mode) => {
          negotiatedMode = mode;
        },
      },
    });
    try {
      await mobileClient.connect();
      assert.equal(
        negotiatedMode,
        "protected",
        `Expected mobile relay handshake to negotiate protected mode, got ${String(negotiatedMode)}`,
      );
      const mobileInfo = mobileClient.getLastServerInfoMessage();
      assert.equal(mobileInfo?.serverId, serverId);
      assert.equal(mobileInfo?.features?.relayProtectedSecurity, true);

      const mobileApi = deps.createPaseoApi(mobileClient);
      const [workspaces, agents, config] = await Promise.all([
        mobileApi.workspaces.list(),
        mobileApi.agents.list(),
        mobileApi.config.get(),
      ]);
      assert.ok(Array.isArray(workspaces.entries), "mobile workspaces.list returned invalid payload");
      assert.ok(Array.isArray(agents.entries), "mobile agents.list returned invalid payload");
      assert.ok(config);
    } finally {
      await mobileClient.close();
    }
    console.log("3. Paseo mobile protected E2EE (Noise_NK) over relay passed");

    // 4. Multi-chunk (> 64 KiB) protected E2EE frame and low-order Curve25519 key rejection.
    await checkMultiChunkProtectedRoundTrip(deps, relayUrl, daemonPublicKeyB64);
    await checkLowOrderCurve25519Rejected(deps, relayUrl);
    console.log("4. Multi-chunk protected E2EE and low-order Curve25519 rejection passed");

    // 5. Legacy E2EE rejected when protected security is required, accepted when opted out.
    await checkLegacyE2eeRejectedByDefault(deps, relayUrl, daemonPublicKeyB64);
    runCli(
      candidate,
      ["daemon", "config", "set", "daemon.relay.requireProtectedSecurity", "false"],
      env,
      home,
    );
    // Wait briefly for the live config watcher to apply the updated setting.
    let legacyOk = false;
    let lastLegacyErr: unknown = null;
    for (let attempt = 0; attempt < 15; attempt++) {
      try {
        await checkLegacyE2eeWhenAllowed(deps, relayUrl, daemonPublicKeyB64);
        legacyOk = true;
        break;
      } catch (err) {
        lastLegacyErr = err;
        await delay(250);
      }
    }
    assert.ok(
      legacyOk,
      `Legacy E2EE did not open after disabling requireProtectedSecurity: ${String(lastLegacyErr)}`,
    );
    console.log("5. Legacy E2EE enforcement and opt-out compatibility passed");

    // Clean stop.
    runCli(candidate, ["daemon", "stop"], env, home);
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      if (daemonProc?.exitCode !== null) {
        resolve(daemonProc?.exitCode ?? null);
        return;
      }
      const timer = setTimeout(() => reject(new Error("Daemon did not exit after stop")), 20_000);
      daemonProc?.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.equal(exitCode, 0, `Daemon exited with non-zero code ${String(exitCode)}`);
    console.log("Standard Paseo and mobile E2EE checks passed");
  } catch (error) {
    if (existsSync(startupLog)) {
      console.error("--- startup.log ---\n" + readFileSync(startupLog, "utf8").trim());
    }
    const daemonLog = path.join(home, "daemon.log");
    if (existsSync(daemonLog)) {
      const lines = readFileSync(daemonLog, "utf8").trim().split("\n");
      console.error("--- daemon.log (tail) ---\n" + lines.slice(-40).join("\n"));
    }
    throw error;
  } finally {
    if (daemonProc && daemonProc.exitCode === null) {
      try {
        if (IS_WIN) {
          daemonProc.kill("SIGKILL");
        } else if (daemonProc.pid) {
          process.kill(-daemonProc.pid, "SIGKILL");
        }
      } catch {
        // already exited
      }
    }
    await relay.close();
    rmSync(home, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
