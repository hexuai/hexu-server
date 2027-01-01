#!/usr/bin/env node
// CPU and latency of one isolated Paseo daemon for fixed amounts of work, for comparing two builds.
//   node scripts/porffor-load.mjs <paseo> <web-ui-dir> [--agents 2000] [--scale 1] [--perf out.data]
// Prints one JSON object: per workload the daemon tree's CPU ms, its worker's user instructions
// (null without perf events) and request latency. --perf records the whole load with perf.
// Needs a built hexu-paseo checkout for its daemon client. Exits 1 on any wrong reply.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const paseoDir = path.resolve(process.env.HEXU_PASEO_DIR || path.join(root, "../hexu-paseo"));
const { DaemonClient } = await import(pathToFileURL(path.join(paseoDir, "packages/client/dist/daemon-client.js")).href);

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    agents: { type: "string", default: "2000" },
    scale: { type: "string", default: "1" },
    perf: { type: "string" },
    only: { type: "string" },
  },
});
const [paseo, webUi] = positionals.map((value) => path.resolve(value));
const agents = Number(values.agents), scale = Number(values.scale);
if (!webUi || !(agents > 0) || !(scale > 0)) {
  console.error("usage: porffor-load.mjs <paseo> <web-ui-dir> [--agents n] [--scale x] [--perf file] [--only names]");
  process.exit(2);
}
const TICK_MS = 1000 / Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (ok, message) => { if (!ok) throw new Error(message); };

const cache = path.join(os.homedir(), ".cache", "paseo-load");
fs.mkdirSync(cache, { recursive: true });
const home = fs.mkdtempSync(path.join(cache, "home-"));
const repo = path.join(home, "projects", "p0");
const env = {
  PATH: "/usr/bin:/bin", HOME: home, PASEO_HOME: home, SHELL: "/bin/sh", LANG: "C.UTF-8", TERM: "dumb",
  PASEO_NODE_ENV: "development", PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD: "0", PASEO_DICTATION_ENABLED: "0",
  PASEO_VOICE_MODE_ENABLED: "0", PASEO_WEB_UI_DIST_DIR: webUi,
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "load", GIT_AUTHOR_EMAIL: "load@example.invalid",
  GIT_COMMITTER_NAME: "load", GIT_COMMITTER_EMAIL: "load@example.invalid",
};
const run = (file, args, cwd = home) => execFileSync(file, args, { env, cwd, timeout: 60_000, stdio: "pipe" });

// fixed IDs, dates and file contents across runs
const uuid = (n) => createHash("sha256").update(`agent ${n}`).digest("hex")
  .replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, "$1-$2-4$3-8$4-$5");
function seed() {
  const epoch = Date.UTC(2026, 0, 1);
  for (let i = 0; i < agents; i++) {
    const cwd = path.join(home, "projects", `p${i % 50}`), dir = path.join(home, "agents", `load-p${i % 50}`);
    if (i < 50) for (const d of [cwd, dir]) fs.mkdirSync(d, { recursive: true });
    const id = uuid(i), at = new Date(epoch - i * 60_000).toISOString();
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
      id, provider: "mock", cwd, createdAt: at, updatedAt: at, lastUserMessageAt: at,
      title: `Agent ${i} with a title of ordinary length`, labels: { batch: String(i % 7) },
      lastStatus: "closed", config: { model: "ten-second-stream", modeId: "load-test" },
      persistence: { provider: "mock", sessionId: id },
    }));
  }
  const line = (f, l) => `export const value_${f}_${l} = compute(${l}, "file ${f}"); // line ${l}\n`;
  for (let f = 0; f < 100; f++) {
    fs.writeFileSync(path.join(repo, `file-${f}.ts`), Array.from({ length: 200 }, (_, l) => line(f, l)).join(""));
  }
  run("git", ["init", "-q", "-b", "main"], repo);
  run("git", ["add", "-A"], repo);
  run("git", ["commit", "-qm", "seed"], repo);
  for (let f = 0; f < 40; f++) {
    fs.writeFileSync(path.join(repo, `file-${f}.ts`),
      Array.from({ length: 200 }, (_, l) => (l % 10 === 3 ? `// changed ${l}\n` : line(f, l))).join(""));
  }
}

function tree(root) {
  const processes = new Map();
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      // count exited children too, including git subprocesses
      const cpu = fields.slice(11, 15).reduce((sum, n) => sum + Number(n), 0) * TICK_MS;
      processes.set(Number(name), {
        parent: Number(fields[1]), cpu, own: (Number(fields[11]) + Number(fields[12])) * TICK_MS,
        name: stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")),
      });
    } catch {}
  }
  check(processes.has(root), "daemon exited");
  const pids = [root];
  for (const pid of pids) for (const [child, p] of processes) if (p.parent === pid) pids.push(child);
  return pids.map((pid) => ({ pid, ...processes.get(pid) }));
}
const memory = (pid) => {
  const rollup = fs.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
  const kb = (key) => Number(new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(rollup)[1]);
  return { rssMb: +(kb("Rss") / 1024).toFixed(1), privateMb: +((kb("Private_Clean") + kb("Private_Dirty")) / 1024).toFixed(1) };
};

let daemon, client, worker;
const results = {};
async function workload(name, count, action) {
  if (values.only && !values.only.split(",").includes(name)) return;
  const n = Math.max(1, Math.round(count * scale)), samples = [];
  await action(-1); // the first request fills caches
  await sleep(300);
  const perf = spawn("perf", ["stat", "-x,", "-e", "instructions:u", "-p", String(worker)], { stdio: ["ignore", "ignore", "pipe"] });
  let report = "";
  perf.on("error", () => {});
  perf.stderr?.on("data", (chunk) => { report += chunk; });
  await sleep(200);
  const total = () => tree(daemon.pid).reduce((sum, p) => sum + p.cpu, 0), workerCpu = () => tree(worker)[0].own;
  const before = total(), beforeWorker = workerCpu();
  for (let i = 0; i < n; i++) {
    const from = performance.now();
    await action(i);
    samples.push(performance.now() - from);
  }
  const cpuMs = total() - before, workerMs = workerCpu() - beforeWorker;
  const closed = new Promise((resolve) => { perf.on("close", resolve); perf.on("error", resolve); });
  perf.kill("SIGINT");
  await closed;
  samples.sort((a, b) => a - b);
  const instructions = /^(\d+),/m.exec(report)?.[1];
  results[name] = {
    n, cpuMsPerOp: +(cpuMs / n).toFixed(3), workerMsPerOp: +(workerMs / n).toFixed(3),
    kiloInstructionsPerOp: instructions ? Math.round(Number(instructions) / n / 1000) : null,
    p50Ms: +samples[samples.length >> 1].toFixed(2), p95Ms: +samples[Math.floor(samples.length * 0.95)].toFixed(2),
  };
}

let recorder;
try {
  seed();
  for (const [key, value] of [["daemon.listen", "127.0.0.1:0"], ["daemon.relay.enabled", "false"], ["features.webUi.enabled", "true"]]) {
    run(paseo, ["daemon", "config", "set", key, value]);
  }
  const logPath = path.join(home, "startup.log"), log = fs.openSync(logPath, "w"), boot = performance.now();
  daemon = spawn(paseo, ["daemon", "run"], { env, cwd: home, stdio: ["ignore", log, log], detached: true });
  let port;
  while (!port) {
    check(daemon.exitCode === null && performance.now() - boot < 120_000, `daemon did not start: ${fs.readFileSync(logPath, "utf8").slice(-2000)}`);
    port = /Listening on 127\.0\.0\.1:(\d+)/.exec(fs.readFileSync(logPath, "utf8"))?.[1];
    await sleep(10);
  }
  results.start = { wallMs: Math.round(performance.now() - boot), cpuMs: tree(daemon.pid).reduce((sum, p) => sum + p.cpu, 0) };
  await sleep(3000);
  // the worker is the largest child of the supervisor
  worker = tree(daemon.pid).slice(1).map((p) => ({ ...p, ...memory(p.pid) })).sort((a, b) => b.rssMb - a.rssMb)[0].pid;
  results.start.settledCpuMs = tree(daemon.pid).reduce((sum, p) => sum + p.cpu, 0);
  results.memoryIdle = memory(worker);
  if (values.perf) recorder = spawn("perf", ["record", "-q", "-e", "instructions:u", "-c", "1000003", "--call-graph", "fp", "-p", String(worker), "-o", values.perf], { stdio: "ignore" });

  client = new DaemonClient({ url: `ws://127.0.0.1:${port}/ws`, clientId: "load", appVersion: "0.22.4" });
  await client.connect();
  const base = `http://127.0.0.1:${port}`;

  await workload("agents_list", 60, async () => {
    const page = await client.fetchAgents({ page: { limit: 100 } });
    check(page.entries.length === Math.min(100, agents), `${page.entries.length} agents listed`);
  });
  await workload("workspaces_list", 60, async () => { check(await client.fetchWorkspaces(), "no workspaces"); });
  await workload("read_file", 200, async (i) => {
    const file = await client.readFile(repo, `file-${(i + 100) % 100}.ts`);
    check(JSON.stringify(file).length > 5000, "short file");
  });
  await workload("commits", 30, async () => { check(await client.listCheckoutCommits(repo), "no commits"); });
  await workload("diff", 15, async () => {
    const diff = await client.getCheckoutDiff(repo, { mode: "uncommitted" });
    check(diff.files.length === 40, `${diff.files.length} files differ`);
  });
  await workload("html", 300, async () => {
    const response = await fetch(base);
    check(response.status === 200 && (await response.text()).includes("<html"), "bad HTML");
  });
  const terminal = (await client.createTerminal(repo, "load")).terminal?.id;
  check(terminal, "no terminal");
  client.onTerminalStreamEvent(() => {});
  await client.subscribeTerminal(terminal);
  await workload("terminal", 30, async (i) => {
    client.sendTerminalInput(terminal, { type: "input", data: `seq 1 2000; printf 'load-%s-done\\n' ${i}\r` });
    for (let tries = 0; ; tries++) {
      const { lines } = await client.captureTerminal(terminal);
      if (lines.some((line) => line.trim() === `load-${i}-done`)) return;
      check(tries < 400, "terminal output did not arrive");
      await sleep(10);
    }
  });
  const agent = await client.createAgent({ config: { provider: "mock", cwd: repo, model: "ten-second-stream" } });
  await workload("turn", 1, async (i) => {
    if (i < 0) return;
    await client.sendMessage(agent.id, "Load turn");
    await sleep(12_000);
  });
  await workload("timeline", 100, async () => {
    const page = await client.fetchAgentTimeline(agent.id, { direction: "tail", limit: 200 });
    check(page.entries.length > 0, "empty timeline");
  });
  await sleep(1000);
  const idleFrom = tree(daemon.pid).reduce((sum, p) => sum + p.cpu, 0);
  await sleep(8000);
  results.idleCpuMsPerSecond = +((tree(daemon.pid).reduce((sum, p) => sum + p.cpu, 0) - idleFrom) / 8).toFixed(2);
  results.memoryAfter = memory(worker);
  if (recorder) { recorder.kill("SIGINT"); await new Promise((resolve) => recorder.on("close", resolve)); }
  await client.close();
  client = undefined;
  run(paseo, ["daemon", "stop"]);
  console.log(JSON.stringify(results));
} catch (error) {
  console.error(error?.stack ?? String(error));
  process.exitCode = 1;
} finally {
  await client?.close().catch(() => {});
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
    await sleep(1000);
    try { process.kill(-daemon.pid, "SIGTERM"); } catch {}
  }
  await sleep(300);
  fs.rmSync(home, { recursive: true, force: true });
}
process.exit();
