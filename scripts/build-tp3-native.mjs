#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const src = join(root, "native", "tp3-napi", "tp3_native.c");
const out = join(root, "native", "tp3-napi", "tp3_native.node");
const dictPath = join(root, "native", "hexu-ui", "src", "tp3_zstd.dict");

const argv = new Set(process.argv.slice(2));
const usePgo =
  !argv.has("--no-pgo") &&
  process.env.TP3_PGO !== "0" &&
  process.platform !== "win32";
const useNativeArch = !argv.has("--portable") && process.env.TP3_PORTABLE !== "1";

function findNodeIncludeDir() {
  const candidates = [
    process.env.NODE_INCLUDE_DIR,
    "/usr/include/node",
    "/usr/local/include/node",
    join(dirname(process.execPath), "..", "include", "node"),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(join(dir, "node_api.h"))) {
      return dir;
    }
  }
  throw new Error(
    `Could not locate node_api.h (checked: ${candidates.join(", ")}). Set NODE_INCLUDE_DIR.`,
  );
}

const includeDir = findNodeIncludeDir();
let cc = process.env.CC;
if (!cc) {
  try {
    execFileSync("clang", ["--version"], { stdio: "ignore" });
    cc = "clang";
  } catch {
    cc = "cc";
  }
}

let useLld = false;
if (process.platform === "linux") {
  try {
    execFileSync(cc, ["-fuse-ld=lld", "-Wl,--version", "-o", "/dev/null"], { stdio: "ignore" });
    useLld = true;
  } catch {}
}

function baseFlags({ strip = true } = {}) {
  const flags = [
    "-O3",
    "-fPIC",
    "-pthread",
    "-fvisibility=hidden",
    "-ffunction-sections",
    "-fdata-sections",
    "-fno-ident",
  ];
  if (useNativeArch) {
    flags.push(process.platform === "darwin" && process.arch === "arm64" ? "-mcpu=native" : "-march=native");
  }
  if (process.platform === "darwin") {
    flags.push("-dynamiclib", "-undefined", "dynamic_lookup", "-Wl,-dead_strip");
    if (strip) flags.push("-Wl,-x");
  } else {
    flags.push(
      "-shared",
      "-Wall",
      "-Wextra",
      "-fno-unwind-tables",
      "-fno-asynchronous-unwind-tables",
      "-Wl,--gc-sections",
      "-Wl,--as-needed",
    );
    if (useLld) {
      flags.push("-fuse-ld=lld", "-Wl,--hash-style=gnu");
      if (strip) flags.push("-Wl,--icf=safe");
    }
    if (strip) flags.push("-s");
  }
  flags.push(`-I${includeDir}`);
  return flags;
}

function runTrainingWorkload(addonPath) {
  const trainScript = `
    const fs = require("node:fs");
    const addon = require(${JSON.stringify(addonPath)});
    const dict = fs.existsSync(${JSON.stringify(dictPath)})
      ? fs.readFileSync(${JSON.stringify(dictPath)})
      : Buffer.from("status: running workspace: hexu");
    const staticDict = Buffer.from(
      "https://github.com/pull/main/feature/origin/worktree/workspace/project/session/" +
      "assistant_messageuser_messagereasoningtool_callrunningidlewaiting" +
      "diff --git a/ b/pub fn impl struct enum trait match Result Option Vec String"
    );

    // 1. LZ4 block compress / decompress across small, medium, large, and incompressible inputs
    const samples = [
      Buffer.from("status: running; agent: ag_01; workspace: hexu; ".repeat(12)),
      Buffer.from("diff --git a/src/daemon_socket.rs b/src/daemon_socket.rs\\n+pub fn decode_tp_frame() {}\\n".repeat(50)),
      Buffer.from("{" + Array.from({ length: 400 }, (_, i) => '"k' + i + '":"value_' + (i % 19) + '"').join(",") + "}"),
      Buffer.alloc(4096).map((_, i) => (i * 131 + 17) & 0xff),
    ];
    const scratch = Buffer.allocUnsafe(128 * 1024);
    for (let iter = 0; iter < 600; iter++) {
      for (const s of samples) {
        const n = addon.lz4CompressBlockInto(s, scratch);
        if (n > 0) {
          const dec = addon.lz4DecompressBlock(scratch.subarray(0, n), s.length);
          if (dec.length !== s.length) throw new Error("lz4 block mismatch");
        }
      }
    }

    // 2. Rolling 64 KiB stream LZ4 encode / decode past ring wrap-around
    const enc = addon.createLz4StreamEncoder(staticDict);
    const dec = addon.createLz4StreamDecoder(staticDict);
    for (let iter = 0; iter < 500; iter++) {
      const s = samples[iter % 3];
      const n = addon.streamCompressInto(enc, s, 0, s.length, scratch);
      if (n > 0) {
        const out = addon.streamDecompress(dec, scratch.subarray(0, n), s.length);
        if (out.length !== s.length) throw new Error("lz4 stream mismatch");
      } else {
        addon.streamRecordUncompressed(enc, s, 0, s.length);
        addon.streamAppendHistory(dec, s);
      }
    }

    // 3. SHM ring write + read across >2 MiB wrap-around + memfd + eventfd + multishot io_uring
    if (typeof addon.createMemfdShm === "function") {
      const shmSize = 128 + 2 * 1024 * 1024;
      const { fd, buffer } = addon.createMemfdShm(shmSize);
      const hdr = new Int32Array(buffer, 0, 32);
      hdr[0] = 0x54503353;
      hdr[1] = 1;
      hdr[2] = 1024 * 1024;
      const rxBuf = Buffer.allocUnsafe(65536);
      const meta = new Int32Array(2);
      const payload = samples[1];
      for (let i = 0; i < 600; i++) {
        if (!addon.shmWriteFrame(buffer, true, 0x02, payload, 0, payload.length, -1)) {
          throw new Error("shmWriteFrame full");
        }
        const got = addon.shmReadFrameInto(buffer, false, rxBuf, meta);
        if (got !== 1 || meta[1] !== payload.length) throw new Error("shmReadFrameInto mismatch");
      }
      if (typeof addon.createEventFd === "function" && typeof addon.createShmWatcher === "function") {
        const efd = addon.createEventFd();
        if (efd >= 0) {
          let wakes = 0;
          const watcher = addon.createShmWatcher(efd, () => { wakes++; }, true);
          for (let i = 0; i < 64; i++) addon.signalEventFd(efd);
          addon.stopShmWatcher(watcher);
          addon.closeFd(efd);
        }
      }
      addon.closeFd(fd);
    }

    // 4. Native terminal frame encoder (small raw + large LZ4)
    const ptySmall = Buffer.from("\\x1b[32mok\\x1b[0m\\r\\n");
    const ptyBig = Buffer.from("\\x1b[32mtest result: ok. 65 passed; 0 failed\\x1b[0m\\r\\n".repeat(80));
    for (let i = 0; i < 800; i++) {
      addon.encodeTerminalFrameInto(1, ptySmall, scratch, true);
      addon.encodeTerminalFrameInto(1, ptyBig, scratch, true);
    }

    // 5. Persistent libzstd ZSTD_CCtx / ZSTD_CDict compress + decompress
    if (typeof addon.zstdInitDict === "function" && addon.zstdInitDict(dict, 3)) {
      for (let i = 0; i < 1200; i++) {
        const s = samples[i % 3];
        const n = addon.zstdCompressDictInto(s, scratch);
        if (n > 0) {
          const out = addon.zstdDecompressDict(scratch.subarray(0, n), s.length);
          if (out.length !== s.length) throw new Error("zstd dict mismatch");
        }
      }
    }
  `;
  execFileSync(process.execPath, ["-e", trainScript], { stdio: "inherit" });
}

if (!usePgo) {
  const args = [...baseFlags(), src, "-o", out];
  console.log(`Building TP3 native N-API addon (non-PGO): ${cc} ${args.join(" ")}`);
  execFileSync(cc, args, { stdio: "inherit" });
  console.log(`Built ${out}`);
  process.exit(0);
}

const profDir = `/tmp/tp3-c-pgo-${process.pid}`;
rmSync(profDir, { recursive: true, force: true });
mkdirSync(profDir, { recursive: true });

try {
  const isClang = process.platform === "darwin" || cc.includes("clang");
  const genFlags = isClang
    ? [`-fprofile-instr-generate=${join(profDir, "tp3.profraw")}`]
    : [`-fprofile-generate=${profDir}`];
  const stage1Args = [...baseFlags({ strip: false }), ...genFlags, src, "-o", out];
  console.log(`[PGO 1/3] Compiling instrumented addon: ${cc} ${stage1Args.join(" ")}`);
  execFileSync(cc, stage1Args, { stdio: "inherit" });

  console.log("[PGO 2/3] Running TP3 native training workload...");
  runTrainingWorkload(out);

  let useFlags;
  if (isClang) {
    const merged = join(profDir, "tp3.profdata");
    const profCmd = process.platform === "darwin" ? "xcrun" : "llvm-profdata";
    const profArgs =
      process.platform === "darwin"
        ? ["llvm-profdata", "merge", "-o", merged, join(profDir, "tp3.profraw")]
        : ["merge", "-o", merged, join(profDir, "tp3.profraw")];
    execFileSync(profCmd, profArgs, { stdio: "inherit" });
    useFlags = [`-fprofile-instr-use=${merged}`, "-flto=thin"];
  } else {
    useFlags = [`-fprofile-use=${profDir}`, "-fprofile-correction", "-flto=auto"];
  }
  const stage2Args = [...baseFlags(), ...useFlags, src, "-o", out];
  console.log(`[PGO 3/3] Compiling PGO+LTO optimized addon: ${cc} ${stage2Args.join(" ")}`);
  execFileSync(cc, stage2Args, { stdio: "inherit" });
  console.log(`Built PGO+LTO ${out}`);
} finally {
  rmSync(profDir, { recursive: true, force: true });
}
