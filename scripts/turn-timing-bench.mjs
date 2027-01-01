import { execFile, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

const revision = "ebde2382a3bd70f81f336611b6533b09443ac992";
const scriptDir = dirname(fileURLToPath(import.meta.url));
const paseo = resolve(process.env.HEXU_PASEO_DIR ?? process.env.PASEO ?? join(scriptDir, "../../hexu-paseo"));
const source = "packages/app/src/timeline/turn-time.ts";
const test = "packages/app/src/timeline/turn-time.test.ts";
const files = [
  source,
  test,
  "packages/app/src/timeline/turn-metrics.ts",
  "packages/app/src/types/stream.ts",
  "packages/app/src/agent-stream/turn-membership.ts",
  "packages/app/src/utils/tool-call-parsers.ts",
  "packages/protocol/src/timeline-turn.ts",
  "packages/protocol/src/timeline-identity.ts",
];

const { values } = parseArgs({
  options: {
    mode: { type: "string", default: "verify" },
    patch: { type: "string" },
    sizes: { type: "string", default: "0,100,1000,10000" },
    heads: { type: "string", default: "1,8" },
    iterations: { type: "string", default: "10000" },
    runs: { type: "string", default: "5" },
  },
});

const { mode } = values;
if (!["verify", "unit", "baseline", "candidate", "both"].includes(mode)) {
  throw new Error("Use --mode verify, unit, baseline, candidate or both");
}
if (mode !== "baseline" && !values.patch) throw new Error("Pass --patch with the candidate diff");

function integer(value, min, max) {
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new Error(`Expected an integer in [${min}, ${max}], received ${value}`);
  }
  return Number(value);
}

function series(value, min, max) {
  const dimensions = value.split(",").map((part) => integer(part, min, max));
  if (dimensions.length > 12) throw new Error("At most 12 values per dimension");
  return dimensions;
}

const runs = integer(values.runs, 1, 30);
const iterations = integer(values.iterations, 1, 1_000_000);
const sizes = series(values.sizes, 0, 100_000);
const heads = series(values.heads, 1, 100);
if (iterations * Math.max(...sizes) > 1_000_000_000) {
  throw new Error("Limit each sample to one billion baseline carried-ID copies");
}
const work = mkdtempSync(join(tmpdir(), "turn-timing-"));
const nodes = join(paseo, "node_modules");
const exec = promisify(execFile);
const capture = async (command, args, cwd) => (await exec(command, args, { cwd })).stdout;
function run(command, args) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { cwd: work, stdio: "inherit" });
    child.once("error", rejectRun);
    child.once("exit", (code, signal) => {
      if (code === 0) resolveRun();
      else rejectRun(new Error(`${command} failed with ${signal ?? code}`));
    });
  });
}

try {
  symlinkSync(nodes, join(work, "node_modules"), "dir");
  for (const file of files) {
    const destination = join(work, file);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, await capture("git", ["-C", paseo, "show", `${revision}:${file}`], work));
  }
  const candidate = source.replace(".ts", "-candidate.ts");
  copyFileSync(join(work, source), join(work, candidate));
  if (values.patch) {
    await run("git", ["apply", resolve(values.patch)]);
  }
  const aliases = {
    "@": join(work, "packages/app/src"),
    "@getpaseo/protocol": join(work, "packages/protocol/src"),
  };
  if (mode === "unit") {
    writeFileSync(
      join(work, "vitest.config.mjs"),
      `export default { resolve: { alias: ${JSON.stringify(aliases)} }, test: { cache: false } };\n`,
    );
    const vitest = join(nodes, "vitest/vitest.mjs");
    const args = [vitest, "run", test, "--bail=1"];
    copyFileSync(join(work, source), join(work, "patched.ts"));
    copyFileSync(join(work, candidate), join(work, source));
    console.log("Baseline");
    await run(process.execPath, args);
    copyFileSync(join(work, "patched.ts"), join(work, source));
    console.log("Candidate");
    await run(process.execPath, args);
  } else {
    if (values.patch) {
      const patched = readFileSync(join(work, source));
      copyFileSync(join(work, candidate), join(work, source));
      writeFileSync(join(work, candidate), patched);
    }
    copyFileSync(join(scriptDir, "turn-timing-fixture.ts"), join(work, "fixture.ts"));
    const build = process.env.ESBUILD_BINARY_PATH || join(nodes, ".bin/esbuild");
    await run(build, [
      "fixture.ts", "--bundle", "--platform=node", "--outfile=fixture.cjs", "--log-level=error",
      ...Object.entries(aliases).map(([name, target]) => `--alias:${name}=${target}`),
    ]);
    if (mode === "verify") {
      await run(process.execPath, ["fixture.cjs", "verify"]);
    } else {
      console.log(JSON.stringify({ revision, mode, node: process.version, runs, sizes, heads, iterations }));
      for (const size of sizes) {
        for (const head of heads) {
          for (let repeat = 0; repeat < runs; repeat += 1) {
            const variants = mode !== "both" ? [mode] : repeat % 2 === 0
              ? ["baseline", "candidate"] : ["candidate", "baseline"];
            for (const variant of variants) {
              const resultFile = join(work, "sample.json");
              rmSync(resultFile, { force: true });
              await run(process.execPath, [
                "--expose-gc", "fixture.cjs", variant, String(size), String(iterations), String(head),
                resultFile,
              ]);
              const sample = JSON.parse(readFileSync(resultFile, "utf8"));
              console.log(JSON.stringify({ repeat, ...sample }));
            }
          }
        }
      }
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
