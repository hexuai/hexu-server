// Terminal cost through native/porffor/pty.mjs: output by size, echo latency, idle CPU.
// One JSON line per case; CPU time is this process, without the child.
import { performance } from "node:perf_hooks";
import { spawn } from "./pty.mjs";

const LINE = "a line of output from a build that is seventy characters long ........";
const SAMPLES = 5;
const ECHOES = 100;
const IDLE_MS = 3000;
const STEP_LIMIT_MS = 15_000;

const cpuMs = () => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
};
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const round = value => Math.round(value * 1000) / 1000;
const report = (name, fields) => console.log(JSON.stringify({ case: name, ...fields }));

function quantile(values, q) {
  const sorted = [...values].sort((a, b) => a - b);
  return round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]);
}

function output(bytes) {
  return new Promise((resolve, reject) => {
    const began = performance.now();
    const before = cpuMs();
    let events = 0;
    let newlines = 0;
    let characters = 0;
    const pty = spawn("/bin/sh", ["-c", `yes '${LINE}' | head -c ${bytes}`]);
    pty.onData(text => {
      events++;
      characters += text.length;
      for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) newlines++;
    });
    pty.onExit(() => {
      if (characters - newlines !== bytes) {
        reject(new Error(`${bytes} bytes written, ${characters - newlines} read`));
      } else { // The terminal turns every line feed into two characters.
        resolve({ ms: performance.now() - began, cpu: cpuMs() - before, events });
      }
    });
  });
}

let last = 0;
for (let bytes = 1; bytes <= 10_000_000; bytes *= 10) {
  const samples = bytes > 1_000_000 ? 3 : SAMPLES;
  if (last * 10 * samples > STEP_LIMIT_MS) {
    report("output", { n: bytes, skipped: `would exceed ${STEP_LIMIT_MS / 1000} s` });
    break;
  }
  const runs = [];
  for (let i = 0; i < samples; i++) runs.push(await output(bytes));
  last = quantile(runs.map(run => run.ms), 0.5);
  report("output", {
    n: bytes,
    samples: runs.length,
    ms: last,
    cpuMs: quantile(runs.map(run => run.cpu), 0.5),
    events: quantile(runs.map(run => run.events), 0.5),
    rssMb: Math.round(process.memoryUsage().rss / 1e6),
  });
}

let received;
const next = () => new Promise(resolve => { received = resolve; });
const cat = spawn("/bin/sh", ["-c", "stty -echo; echo ready; exec cat"]);
cat.onData(text => received?.(text));
while (!(await next()).includes("ready"));
const echoes = [];
for (let i = 0; i < ECHOES; i++) {
  await delay(20 + (i * 7) % 20);
  const began = performance.now();
  const echoed = next();
  cat.write("x\n");
  await echoed;
  echoes.push(performance.now() - began);
}
report("echo", { samples: ECHOES, medianMs: quantile(echoes, 0.5), p95Ms: quantile(echoes, 0.95) });

received = undefined;
const before = cpuMs();
const began = performance.now();
await delay(IDLE_MS);
report("idle", { cpuMsPerSecond: round((cpuMs() - before) / (performance.now() - began) * 1000) });
cat.onExit(() => process.exit(0));
cat.kill("SIGKILL");
