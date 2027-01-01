// Run with bun scripts/porffor-span-oom-check.ts <prepared Porffor checkout>.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const compiler = process.argv[2];
assert.ok(compiler, "Pass the prepared Porffor checkout");
const work = mkdtempSync(join(tmpdir(), "porffor-span-oom-"));

function run(command: string, ...args: string[]) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function compileWithCap(name: string, source: string, capMb: number) {
  const input = join(work, `${name}.mjs`);
  const generated = join(work, `${name}.c`);
  const binary = join(work, name);
  writeFileSync(input, source);
  run(process.env.NODE ?? "node", "--experimental-import-text",
    resolve(compiler, "runtime/index.js"), "c", "-O2", "-j=2", input, "-o", generated);
  const c = readFileSync(generated, "utf8");
  const cap = /^#define PORF_HEAP_LIMIT .+$/m;
  assert.match(c, cap);
  writeFileSync(generated, c.replace(cap, `#define PORF_HEAP_LIMIT (${capMb}ull << 20)`));
  run(process.env.CC ?? "cc", "-O1", generated, "-lm", "-o", binary);
  return binary;
}

function expectFailure(binary: string) {
  const result = spawnSync(binary, { encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  return result.stderr;
}

try {
  const oomBin = compileWithCap("span-oom", `
    const retained = [];
    for (let i = 0; i < 32; i++) retained.push(new ArrayBuffer(1531904));
    console.log(retained.length);
  `, 32);
  const stderr = expectFailure(oomBin);
  assert.match(stderr, /^Uncaught RangeError$/m);
  assert.match(stderr, /^porffor: out of memory \(span 188 pages; heap_top=\d+\)$/m);
  const details = /^porffor: span allocation details \(req=(\d+) type=(\d+) live_bytes=(\d+) free_pages=(\d+) largest_free_run=(\d+)\)$/m.exec(stderr);
  assert.ok(details, stderr);
  const [, request, type, live, free, largest] = details.map(Number);
  assert.equal(Math.ceil(request / 8192), 188);
  assert.ok(type >= 0 && live > 0);
  assert.ok(largest <= free && largest < 188);

  const recoverBin = compileWithCap("span-recover", `
    const retained = [];
    try {
      for (let i = 0; i < 32; i++) retained.push(new ArrayBuffer(1531904));
    } catch (error) {
      console.log(error instanceof RangeError, retained[0].byteLength);
      retained.length = 0;
    }
    console.log(new ArrayBuffer(1531904).byteLength);
  `, 32);
  assert.match(run(recoverBin), /^true 1531904\n1531904$/m);

  const smallBin = compileWithCap("small-oom", `
    const retained = new Array(4096);
    for (let i = 0; i < retained.length; i++) retained[i] = new ArrayBuffer(8184);
    console.log(retained.length);
  `, 32);
  assert.match(expectFailure(smallBin), /gc heap limit; req=8192 /);

  // A contiguous free run straddling porf_gc_run_cursor must be found instead of aborting.
  const wrapBin = compileWithCap("span-wrap", `
    const bufs = [];
    // Fill ~30.5 MiB of the 32 MiB cap with 100-page (800 KiB) buffers.
    for (let i = 0; i < 38; i++) bufs.push(new ArrayBuffer(811008));
    // Fill remaining headroom with 16-page (128 KiB) buffers so heap_top is within <25 pages of 32 MiB,
    // pinning heap_top high so subsequent 25-page and 188-page allocations must reuse freed pages.
    const capFill = [];
    for (let i = 0; i < 17; i++) capFill.push(new ArrayBuffer(122880));
    // Free bufs[2] (100 pages), then allocate a 25-page buffer so GC sweeps bufs[2] and
    // porf_gc_pool_run(25) places porf_gc_run_cursor at bufs[2]_start + 25.
    bufs[2] = null;
    let mid = new ArrayBuffer(196608);
    // Free bufs[1] (100p), mid (25p), and bufs[3] (100p): 300 contiguous free pages straddle the cursor
    // with 125 pages below and 175 pages above (< 188 on each side).
    bufs[1] = null;
    bufs[3] = null;
    mid = null;
    const big = new ArrayBuffer(1531904);
    console.log(big.byteLength, capFill.length, bufs.length);
  `, 32);
  const wrapResult = spawnSync("sh", ["-c", 'ulimit -c 0; exec "$1"', "sh", wrapBin], { encoding: "utf8" });
  assert.equal(wrapResult.status, 0, `expected wrap-around span allocation to succeed, got signal=${wrapResult.signal} stderr=${wrapResult.stderr}`);
  assert.match(wrapResult.stdout, /^1531904 17 38$/m);
} finally {
  rmSync(work, { recursive: true, force: true });
}
