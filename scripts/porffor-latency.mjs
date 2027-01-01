#!/usr/bin/env node
// Round-trip time of a ping to an isolated daemon that holds many agents while some of them stream
// (requires built paseo client).
//   node scripts/porffor-latency.mjs <paseo> <web-ui-dir> [--agents 20000] [--turns 12] [--clients 12]
//     [--reads 5 (timeline pages a second)] [--warmup 60] [--seconds 90]
// Emits JSON: ping percentiles in ms, share of pings over 2 ms, worker memory and CPU.
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Worker } from "node:worker_threads";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const paseoDir = path.resolve(process.env.HEXU_PASEO_DIR || path.join(root, "../hexu-paseo"));
const { DaemonClient } = await import(pathToFileURL(path.join(paseoDir, "packages/client/dist/daemon-client.js")).href);

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    agents: { type: "string", default: "20000" },
    turns: { type: "string", default: "12" },
    clients: { type: "string", default: "12" },
    reads: { type: "string", default: "5" },
    warmup: { type: "string", default: "60" },
    seconds: { type: "string", default: "90" },
  },
});
const [paseo, webUi] = positionals.map((value) => path.resolve(value));
const [agents, turns, clients, reads, warmup, seconds] = ["agents", "turns", "clients", "reads", "warmup", "seconds"].map((k) => Number(values[k]));
if (!webUi || ![agents, clients, seconds].every((n) => n > 0) || !(turns >= 0) || !(reads >= 0) || !(warmup >= 0)) {
  console.error("usage: porffor-latency.mjs <paseo> <web-ui-dir> [options]");
  process.exit(2);
}
const TICK_MS = 1000 / Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (ok, message) => { if (!ok) throw new Error(message); };

const cache = path.join(os.homedir(), ".cache", "paseo-latency");
fs.mkdirSync(cache, { recursive: true });
const home = fs.mkdtempSync(path.join(cache, "home-"));
const env = {
  PATH: "/usr/bin:/bin", HOME: home, PASEO_HOME: home, SHELL: "/bin/sh", LANG: "C.UTF-8", TERM: "dumb",
  PASEO_NODE_ENV: "development", PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD: "0", PASEO_DICTATION_ENABLED: "0",
  PASEO_VOICE_MODE_ENABLED: "0", PASEO_WEB_UI_DIST_DIR: webUi,
};

function seed() {
  const now = Date.now();
  for (let i = 0; i < agents; i++) {
    const cwd = path.join(home, "projects", `p${i % 50}`), dir = path.join(home, "agents", `latency-p${i % 50}`);
    if (i < 50) for (const d of [cwd, dir]) fs.mkdirSync(d, { recursive: true });
    const id = randomUUID(), at = new Date(now - i * 60_000).toISOString();
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
      id, provider: "mock", cwd, createdAt: at, updatedAt: at, lastUserMessageAt: at,
      title: `Agent ${i} with a title of ordinary length`, labels: { batch: String(i % 7) },
      lastStatus: "closed", config: { model: "ten-second-stream", modeId: "load-test" },
      persistence: { provider: "mock", sessionId: id },
    }));
  }
}

function descendants(root) {
  const all = new Map();
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      all.set(Number(name), { pid: Number(name), parent: Number(fields[1]), rss: Number(fields[21]), cpuMs: (Number(fields[11]) + Number(fields[12])) * TICK_MS });
    } catch {}
  }
  const pids = [root];
  for (const pid of pids) for (const p of all.values()) if (p.parent === pid) pids.push(p.pid);
  return pids.map((pid) => all.get(pid)).filter(Boolean).sort((x, y) => y.rss - x.rss);
}
const status = (pid, key) => Number(new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"))[1]) / 1024;

let daemon;
try {
  seed();
  for (const [key, value] of [["daemon.listen", "127.0.0.1:0"], ["daemon.relay.enabled", "false"]]) {
    execFileSync(paseo, ["daemon", "config", "set", key, value], { env, cwd: home, timeout: 60_000, stdio: "pipe" });
  }
  const logPath = path.join(home, "startup.log"), log = fs.openSync(logPath, "w");
  daemon = spawn(paseo, ["daemon", "run"], { env, cwd: home, stdio: ["ignore", log, log], detached: true });
  let port;
  for (let waited = 0; !port; waited += 50) {
    const text = fs.readFileSync(logPath, "utf8");
    check(daemon.exitCode === null && waited < 180_000, `daemon did not start: ${text.slice(-2000)}`);
    port = /Listening on 127\.0\.0\.1:(\d+)/.exec(text)?.[1];
    await sleep(50);
  }
  const url = `ws://127.0.0.1:${port}/ws`;
  const views = [];
  for (let i = 0; i < clients; i++) {
    const client = new DaemonClient({ url, clientId: `latency-${i}`, appVersion: "0.23.0" });
    await client.connect();
    await client.fetchAgents({ page: { limit: 100 }, subscribe: {} });
    views.push(client);
  }
  const streaming = [];
  for (let i = 0; i < turns; i++) {
    const agent = await views[0].createAgent({ config: { provider: "mock", cwd: path.join(home, "projects", `p${i % 50}`), model: "five-minute-stream" } });
    await views[0].sendMessage(agent.id, "Latency turn");
    streaming.push(agent.id);
  }

  const probe = new Worker(new URL("./porffor-latency-probe.mjs", import.meta.url), { workerData: { url, seconds } });
  const fromProbe = () => new Promise((resolve, reject) => { probe.once("message", resolve); probe.once("error", reject); });
  await fromProbe();
  let reading = 0;
  const reader = reads > 0 && streaming.length > 0 ? setInterval(() => {
    const id = streaming[reading++ % streaming.length];
    views[reading % views.length].fetchAgentTimeline(id, { direction: "tail", limit: 200 }).catch(() => {});
  }, 1000 / reads) : null;
  await sleep(warmup * 1000);
  const worker = descendants(daemon.pid)[0].pid;
  const cpu = () => descendants(daemon.pid).find((p) => p.pid === worker).cpuMs;
  const cpuBefore = cpu(), measured = fromProbe();
  probe.postMessage("start");
  const samples = await measured;
  const cpuPercent = Math.round((cpu() - cpuBefore) / (seconds * 10));
  if (process.env.LATENCY_VERBOSE) console.error(`worker ${worker}, slowest: ${samples.map((ms, i) => [i, Math.round(ms)]).sort((x, y) => y[1] - x[1]).slice(0, 12).map(([i, ms]) => `#${i} ${ms}`).join(", ")}\n${fs.readFileSync(logPath, "utf8").split("\n").filter((l) => /eventLoopDelay|slow_request/.test(l)).map((l) => /"eventLoopDelay":\{[^}]*\}|"heapUsed":\d+|"requestType":"[^"]*","durationMs":\d+/g[Symbol.match](l)?.join(" ")).slice(-8).join("\n")}`);
  samples.sort((a, b) => a - b);
  const at = (p) => +samples[Math.min(samples.length - 1, Math.floor(samples.length * p))].toFixed(2);
  console.log(JSON.stringify({
    pings: samples.length, p50: at(0.5), p90: at(0.9), p95: at(0.95), p99: at(0.99), max: at(1),
    over50ms: samples.filter((ms) => ms > 50).length, over2msPercent: +(100 * samples.filter((ms) => ms > 2).length / samples.length).toFixed(2),
    rssMb: Math.round(status(worker, "VmRSS")), peakRssMb: Math.round(status(worker, "VmHWM")), cpuPercent,
  }));
  clearInterval(reader);
  for (const client of views) await client.close();
} finally {
  if (daemon && daemon.exitCode === null) {
    const gone = new Promise((resolve) => daemon.on("exit", resolve));
    process.kill(-daemon.pid, "SIGTERM");
    await Promise.race([gone, sleep(15_000)]);
    if (daemon.exitCode === null && daemon.signalCode === null) process.kill(-daemon.pid, "SIGKILL");
  }
  fs.rmSync(home, { recursive: true, force: true });
}
process.exit(0);
