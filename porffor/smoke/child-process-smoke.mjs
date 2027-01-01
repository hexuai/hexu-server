import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";

// Node reads an explicit undefined maxBuffer as no limit.
const command = process.platform === "win32"
  ? ["node", ["-e", "process.stdout.write('x'.repeat(3000000))"]]
  : ["/bin/sh", ["-c", "head -c 3000000 /dev/zero | tr '\\0' x"]];
const options = { encoding: "utf8", timeout: undefined, killSignal: undefined, signal: undefined, cwd: undefined, maxBuffer: undefined };
const lengths = [
  (await promisify(execFile)(...command, options)).stdout.length,
  execFileSync(...command, options).length,
  spawnSync(...command, options).stdout.length,
];
if (lengths.some((length) => length !== 3_000_000)) throw new Error(`maxBuffer undefined: read ${lengths}`);

const limited = await promisify(execFile)(...command, { maxBuffer: 1000 }).catch((error) => error.code);
if (limited !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new Error(`maxBuffer 1000: ${limited}`);
for (const maxBuffer of ["1", -1]) {
  let code;
  try { execFileSync(...command, { maxBuffer }); } catch (error) { code = error.code; }
  if (!/^ERR_(INVALID_ARG_TYPE|OUT_OF_RANGE)$/.test(code)) throw new Error(`maxBuffer ${maxBuffer}: ${code}`);
}
console.log("Native child process option checks passed");
