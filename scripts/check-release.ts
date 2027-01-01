// Installs a finished server the way a user does, and checks that it starts with every plugin and compiles none.
// Needs a user without a ~/.paseo, such as a fresh CI runner.
//   check-release.ts <hexu CLI> <hexu-server binary>
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

interface ListedPlugin {
  id: string;
  enabled: boolean;
  status: string;
  error?: string;
}

const START_LIMIT_MS = 60_000;
const COMMAND_LIMIT_MS = 120_000;

const [cli, server] = process.argv.slice(2).map((path) => resolve(path));
if (!cli || !server) throw new Error("usage: check-release.ts <hexu CLI> <hexu-server binary>");
const home = join(homedir(), ".paseo");
if (existsSync(home)) throw new Error(`${home} exists. Run this as a user without one.`);

const env = { ...process.env, PASEO_RELAY_ENABLED: "false" };
const expectedTag = process.env.HEXU_SERVER_RELEASE_TAG;
// The daemon outlives `start`, so it must not hold a pipe this script waits for.
function run(program: string, ...args: string[]): void {
  console.log(`> ${args.join(" ")}`);
  execFileSync(program, args, { env, stdio: "inherit", timeout: COMMAND_LIMIT_MS });
}

async function settledPlugins(): Promise<ListedPlugin[]> {
  const deadline = Date.now() + START_LIMIT_MS;
  for (;;) {
    const output = execFileSync(server, ["plugin", "ls", "--json"], {
      env,
      encoding: "utf8",
      timeout: COMMAND_LIMIT_MS,
    });
    const plugins = JSON.parse(output) as ListedPlugin[];
    const waiting = plugins.filter((plugin) => plugin.enabled && plugin.status !== "running");
    if (waiting.length === 0 || Date.now() > deadline) return plugins;
    await delay(1_000);
  }
}

/** Calls a plugin the way the app does. */
async function callPlugin(pluginId: string, method: string): Promise<Record<string, unknown>> {
  const { listen } = JSON.parse(readFileSync(join(home, "paseo.pid"), "utf8")) as { listen: string };
  const signal = AbortSignal.timeout(START_LIMIT_MS);
  const ws = new WebSocket(`ws://${listen}/ws`);
  try {
    await once(ws, "open", { signal });
    const messages = on(ws, "message", { signal });
    ws.send(JSON.stringify({ type: "hello", clientId: `release_${randomUUID()}`, clientType: "cli", protocolVersion: 1 }));
    const requestId = randomUUID();
    for await (const [event] of messages) {
      if (typeof event.data !== "string") continue;
      const { message } = JSON.parse(event.data);
      if (message?.type === "status" && message.payload.status === "server_info") {
        if (expectedTag && message.payload.hexuTag !== expectedTag) {
          throw new Error(`Expected the running server to report ${expectedTag}, got ${message.payload.hexuTag ?? "no release tag"}`);
        }
        const request = { type: "plugin.rpc.invoke.request", requestId, pluginId, method, input: {} };
        ws.send(JSON.stringify({ type: "session", message: request }));
      } else if (message?.payload?.requestId === requestId) {
        if (message.type !== "plugin.rpc.invoke.response") throw new Error(JSON.stringify(message.payload));
        return message.payload.output;
      }
    }
    throw new Error("the connection closed");
  } finally {
    ws.close();
  }
}

const FREEZE_DRIVERS: Partial<Record<NodeJS.Platform, string>> = {
  linux: "linux-cgroup",
  win32: "windows-win32",
  darwin: "macos-posix",
};

const problems: string[] = [];
run(cli, "install", server);
run(cli, "start");
try {
  for (const plugin of await settledPlugins()) {
    if (!plugin.enabled) run(server, "plugin", "enable", plugin.id);
  }
  const plugins = await settledPlugins();
  console.table(plugins.map(({ id, enabled, status }) => ({ id, enabled, status })));
  if (plugins.length === 0) problems.push("no bundled plugin is installed");
  for (const plugin of plugins) {
    if (plugin.status !== "running") {
      problems.push(`${plugin.id} is ${plugin.status}: ${plugin.error ?? "no error given"}`);
    }
  }
  // The plugin runs without its helper too, but then it cannot freeze anything.
  try {
    const dashboard = await callPlugin("agent-freeze", "agent_freeze.dashboard");
    console.log("agent_freeze.dashboard:", dashboard);
    if (dashboard.memory !== FREEZE_DRIVERS[process.platform]) {
      problems.push(`agent-freeze cannot freeze in memory: ${dashboard.diagnostic}`);
    }
  } catch (error) {
    problems.push(`agent_freeze.dashboard failed: ${error}`);
  }
} finally {
  run(cli, "stop");
}

const compiled = join(home, "native-plugins");
if (existsSync(compiled) && readdirSync(compiled).length > 0) {
  problems.push(`plugins were compiled: ${readdirSync(compiled).join(", ")}`);
}
const log = readFileSync(join(home, "daemon.log"), "utf8").split("\n");
const failed = log.filter((line) => line.includes("Failed to start built-in plugin"));
if (failed.length > 0) {
  problems.push(`${failed.length} built-in plugins of Paseo did not start, the first with: ${failed[0]}`);
}
// The plugin keeps running without its program, and records nothing.
const stopped = log.find((line) => line.includes("Parquet writer stopped"));
if (stopped) problems.push(`hexu-parquet does not run: ${stopped}`);
if (problems.length > 0) {
  console.error(`The release is broken:\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log("Every plugin runs with its helper, and none was compiled.");
