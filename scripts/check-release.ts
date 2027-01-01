// Installs a finished server the way a user does, and checks that it starts with every plugin and compiles none.
// Needs a user without a ~/.paseo, such as a fresh CI runner.
//   check-release.ts <hexu CLI> <hexu-server binary>
import { execFileSync } from "node:child_process";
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
console.log("Every plugin runs and none was compiled.");
