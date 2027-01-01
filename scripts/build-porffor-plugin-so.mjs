#!/usr/bin/env node
/**
 * Precompile a Hexu/Paseo client plugin (.tsx/.ts/.js) through Porffor into a native
 * shared library (.so on Linux, .dll on Windows, .dylib on macOS) that `hexu-ui` loads
 * dynamically with zero embedded JS engine.
 *
 * Usage:
 *   node scripts/build-porffor-plugin-so.mjs <plugin entry> <output.{so,dll,dylib}> [--portable] [--target=<os>-<arch>]
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const startedAt = new Date();
const cliArgs = process.argv.slice(2);
const positional = [];
let portable = false;
let targetOverride = null;
for (const arg of cliArgs) {
  if (arg === "--portable") portable = true;
  else if (arg.startsWith("--target=")) targetOverride = arg.slice("--target=".length);
  else positional.push(arg);
}

const [inputPath, outputPath] = positional;
if (!inputPath || !outputPath) {
  console.error(
    "Usage: node scripts/build-porffor-plugin-so.mjs <input.tsx> <output.{so,dll,dylib}> [--portable] [--target=<os>-<arch>]",
  );
  process.exit(1);
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
// An installed release has this script in plugin-runtime, beside the programs that it needs.
const exe = process.platform === "win32" ? ".exe" : "";
function bundled(name) {
  const file = path.join(scriptDir, name + exe);
  return fs.existsSync(file) ? file : null;
}
const paseoDir = path.resolve(process.env.HEXU_PASEO_DIR || path.join(repoRoot, "..", "hexu-paseo"));

function resolveTarget(spec) {
  if (!spec) {
    const osName = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "darwin" : "linux";
    const archName = process.arch === "arm64" ? "arm64" : "x64";
    return { os: osName, arch: archName };
  }
  const normalized = spec.toLowerCase();
  const map = {
    "linux-x64": { os: "linux", arch: "x64" },
    "linux-x86_64": { os: "linux", arch: "x64" },
    "linux-arm64": { os: "linux", arch: "arm64" },
    "linux-aarch64": { os: "linux", arch: "arm64" },
    "windows-x64": { os: "windows", arch: "x64" },
    "windows-x86_64": { os: "windows", arch: "x64" },
    "win32-x64": { os: "windows", arch: "x64" },
    "darwin-arm64": { os: "darwin", arch: "arm64" },
    "macos-aarch64": { os: "darwin", arch: "arm64" },
    "macos-arm64": { os: "darwin", arch: "arm64" },
    "darwin-x64": { os: "darwin", arch: "x64" },
    "macos-x86_64": { os: "darwin", arch: "x64" },
    "macos-x64": { os: "darwin", arch: "x64" },
  };
  const resolved = map[normalized];
  if (!resolved) {
    throw new Error(`Unsupported plugin target: ${spec}`);
  }
  return resolved;
}

/** The command that runs Porffor. */
function findPorffor() {
  const onNode = (entry) => [process.execPath, "--experimental-import-text", entry];
  if (process.env.PORF_ENTRY && fs.existsSync(process.env.PORF_ENTRY)) {
    return onNode(process.env.PORF_ENTRY);
  }
  const native = bundled("porf");
  if (native) return [native];
  const base = path.join(repoRoot, ".scratch", "porffor");
  if (fs.existsSync(base)) {
    const dirs = fs
      .readdirSync(base)
      .map((name) => {
        const full = path.join(base, name, "runtime", "index.js");
        return fs.existsSync(full) ? { full, mtime: fs.statSync(full).mtimeMs } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime);
    if (dirs.length > 0) return onNode(dirs[0].full);
  }
  throw new Error("Could not locate Porffor under .scratch/porffor/. Run `make porffor-compiler` first.");
}

function findEsbuild() {
  const isWin = process.platform === "win32";
  const nativePkg = `@esbuild/${process.platform}-${process.arch}`;
  const nativeSubpath = isWin ? "esbuild.exe" : path.join("bin", "esbuild");
  const candidates = [
    process.env.ESBUILD_BINARY_PATH,
    bundled("esbuild"),
    path.join(paseoDir, "node_modules", nativePkg, nativeSubpath),
    path.join(repoRoot, "work", "paseo", "node_modules", nativePkg, nativeSubpath),
    path.join(paseoDir, "node_modules", ".bin", isWin ? "esbuild.exe" : "esbuild"),
    path.join(repoRoot, "work", "paseo", "node_modules", ".bin", isWin ? "esbuild.exe" : "esbuild"),
    isWin ? "esbuild.exe" : "esbuild",
  ].filter(Boolean);
  for (const bin of candidates) {
    try {
      execFileSync(bin, ["--version"], { stdio: "ignore" });
      return bin;
    } catch {}
  }
  throw new Error(`esbuild not found in PATH or ${path.join(paseoDir, "node_modules", nativePkg, nativeSubpath)}`);
}

/** The first C compiler that starts. */
function findCc(names) {
  for (const name of process.env.CC ? [process.env.CC] : names) {
    try {
      execFileSync(name, ["--version"], { stdio: "ignore" });
      return name;
    } catch {}
  }
  throw new Error(`Compiling a plugin needs a C compiler. Install ${names.at(-1)} and try again.`);
}

const target = resolveTarget(targetOverride);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-porf-so-"));

try {
  const hostDir = path.join(scriptDir, "plugin-host");
  const sdkPath = path.join(hostDir, "paseo.js");

  // If the plugin entry is a self-wrapped `new Function("require", "module", "exports", "<cjs>")`
  // bundle (like better-paseo's prebuilt index.client.ts), unwrap it at build time so Porffor
  // can AOT-compile it without runtime `new Function`.
  let absInput = path.resolve(inputPath);
  const rawSrc = fs.readFileSync(absInput, "utf8");
  const headless = path.basename(absInput) === "paseo-plugin.json";
  if (headless) absInput = path.join(hostDir, "headless-entry.js");
  const wrappedMatch = !headless && rawSrc.match(
    /new Function\(\s*"require"\s*,\s*"module"\s*,\s*"exports"\s*,\s*("(?:[^"\\]|\\.)*")\s*\)/s,
  );
  if (wrappedMatch) {
    let unwrappedCode = JSON.parse(wrappedMatch[1]);
    // Also statically inline sibling `server/tasks-chunk.ts` if present (better-paseo Tasks & Settings chunk).
    const chunkTsPath = path.join(path.dirname(absInput), "server", "tasks-chunk.ts");
    if (fs.existsSync(chunkTsPath)) {
      const chunkSrc = fs.readFileSync(chunkTsPath, "utf8");
      const chunkMatch = chunkSrc.match(/id:\s*"([^"]+)"\s*,\s*code:\s*("(?:[^"\\]|\\.)*")/s);
      if (chunkMatch) {
        const chunkId = chunkMatch[1];
        const chunkCode = JSON.parse(chunkMatch[2]);
        const chunkModPath = path.join(tmpDir, "static_chunk.cjs");
        fs.writeFileSync(
          chunkModPath,
          `module.exports = function(require, module, exports) {\n${chunkCode}\n};\n`,
          "utf8",
        );
        unwrappedCode =
          `globalThis.__paseoStaticChunk = require(${JSON.stringify(chunkModPath)});\n` +
          `globalThis.__betterPaseoTasksChunk = { id: ${JSON.stringify(chunkId)}, code: "__static__" };\n` +
          unwrappedCode
            .replace(
              /new Function\("require","module","exports",[a-zA-Z0-9_$]+\)/g,
              "globalThis.__paseoStaticChunk",
            )
            .replace(
              /hostRequire:\s*[a-zA-Z0-9_$]+\s*=>\s*require\([a-zA-Z0-9_$]+\)/g,
              `hostRequire: () => require(${JSON.stringify(sdkPath)})`,
            );
      }
    }
    const unwrappedPath = path.join(tmpDir, "unwrapped.cjs");
    fs.writeFileSync(unwrappedPath, unwrappedCode, "utf8");
    absInput = unwrappedPath;
  }

  // The browser half of a DSH plugin is in a folder of its own, such as `lib`.
  const entryDir = path.dirname(path.resolve(inputPath));
  const manifest = [entryDir, path.dirname(entryDir)]
    .map((dir) => path.join(dir, "paseo-plugin.json"))
    .find((file) => fs.existsSync(file)) ?? path.join(entryDir, "paseo-plugin.json");
  const manifestPath = fs.existsSync(manifest) ? manifest : path.join(tmpDir, "manifest.json");
  if (manifestPath !== manifest) fs.writeFileSync(manifestPath, "{}");

  // Which SDK the plugin was written for.
  const kind = headless || path.basename(inputPath).startsWith("index.hexu.")
    ? "hexu"
    : rawSrc.includes("window.__ModuleLoader__") ? "dsh" : "paseo";
  const dsh = kind === "dsh"
    ? [`--alias:dsh-client=${absInput}`, `--inject:${path.join(hostDir, "dsh-globals.js")}`]
    : [];

  // 1. Bundle TSX -> plain JS with esbuild.
  const esbuild = findEsbuild();
  const bundleJs = path.join(tmpDir, "bundle.js");
  execFileSync(
    esbuild,
    [
      path.join(hostDir, "main.js"),
      "--bundle",
      "--format=esm",
      "--jsx=automatic",
      `--inject:${path.join(hostDir, "globals.js")}`,
      `--alias:plugin-adapter=${path.join(hostDir, kind + ".js")}`,
      `--alias:plugin-manifest=${manifestPath}`,
      `--alias:plugin-entry=${kind === "dsh" ? path.join(hostDir, "dsh-entry.js") : absInput}`,
      ...dsh,
      `--alias:hexu/plugin=${path.join(hostDir, "hexu.js")}`,
      `--alias:react/jsx-runtime=${sdkPath}`,
      `--alias:react/jsx-dev-runtime=${sdkPath}`,
      `--alias:react=${sdkPath}`,
      `--alias:react-native=${sdkPath}`,
      `--alias:@getpaseo/plugin=${sdkPath}`,
      `--alias:@getpaseo/plugin/client=${sdkPath}`,
      `--alias:@getpaseo/plugin/client/ui=${sdkPath}`,
      `--alias:@getpaseo/plugin/client/react-native=${sdkPath}`,
      `--alias:@tanstack/react-query=${sdkPath}`,
      `--alias:zod=${sdkPath}`,
      `--outfile=${bundleJs}`,
    ],
    { stdio: "inherit" },
  );

  if (process.env.PORFFOR_BUNDLE_ONLY === "1") {
    const absOut = path.resolve(outputPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.copyFileSync(bundleJs, absOut);
    console.log(`Bundled JS to ${absOut}`);
    process.exit(0);
  }

  // 2. Compile bundled JS -> C via Porffor.
  const [porffor, ...porfforArgs] = findPorffor();
  const rawPorfC = path.join(tmpDir, "porf_raw.c");
  const rawFd = fs.openSync(rawPorfC, "w");
  try {
    execFileSync(
      porffor,
      [...porfforArgs, "c", "--compress-data", bundleJs],
      { stdio: ["ignore", rawFd, "inherit"] },
    );
  } finally {
    fs.closeSync(rawFd);
  }
  const porfC = fs.readFileSync(rawPorfC, "utf8");

  // 3. Wrap generated C with direct jsval bytestring/UTF-16 extraction (zero stdout hijacking).
  const bstrTypeMatch = porfC.match(/porf_bstr_new\(u32 len\)\s*\{\s*const u32 s = porf_alloc\(4 \+ len, (\d+)\);/);
  const wideTypeMatch = porfC.match(/const u32 wide = a\.type == (\d+) \|\| b\.type == \1;/);
  const prepareFnMatch = porfC.match(/PORF_CC jsval (p_[a-zA-Z0-9_]*__paseo_prepare_frame[a-zA-Z0-9_]*)\(jsval/);
  const renderFnMatch = porfC.match(/PORF_CC jsval (p_[a-zA-Z0-9_]*__paseo_render_frame[a-zA-Z0-9_]*)\(jsval/);
  const dirtyFnMatch = porfC.match(/PORF_CC jsval (p_[a-zA-Z0-9_]*__paseo_needs_rerender[a-zA-Z0-9_]*)\(jsval/);
  const uncaughtFnMatch = porfC.match(/PORF_CC jsval (p_[a-zA-Z0-9_]*__paseo_uncaught[a-zA-Z0-9_]*)\(jsval/);
  const runJobsMatch = porfC.match(/PORF_CC jsval (p_[a-zA-Z0-9_]*__Porffor_promise_runJobs[a-zA-Z0-9_]*)\(void\)/);
  if (!bstrTypeMatch || !prepareFnMatch || !renderFnMatch || !uncaughtFnMatch) {
    throw new Error("Could not locate porf_bstr_new or the __paseo_* functions in Porffor C output");
  }
  const bstrType = bstrTypeMatch[1];
  const wideType = wideTypeMatch ? wideTypeMatch[1] : "67";
  const prepareFnSym = prepareFnMatch[1];
  const renderFnSym = renderFnMatch[1];
  const dirtyFnSym = dirtyFnMatch ? dirtyFnMatch[1] : null;
  const uncaughtFnSym = uncaughtFnMatch[1];
  const runJobsSym = runJobsMatch ? runJobsMatch[1] : null;

  const wrappedC = path.join(tmpDir, "plugin.c");
  const patchedPorfC = porfC.replace(
    "AddVectoredExceptionHandler(1, porf_win_crash);",
    "(void)porf_win_crash;",
  );
  const cHeader = `
#ifdef __linux__
#define _GNU_SOURCE
#define __executable_start __ehdr_start
#endif
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#define main paseo_porf_main
`;
  const cFooter = `
#undef main

#ifdef _WIN32
#define PASEO_PLUGIN_EXPORT __declspec(dllexport)
#else
#define PASEO_PLUGIN_EXPORT __attribute__((visibility("default")))
#endif

static int paseo_porf_initialized = 0;

static char* paseo_jsval_to_utf8(jsval v, size_t* out_len) {
  u32 ptr = (u32)v.val;
  u32 len = *(u32*)(MEM + ptr);
  if (v.type == ${bstrType}) {
    // Latin-1 / ASCII bytestring -> UTF-8
    char* buf = (char*)malloc((size_t)len * 2 + 1);
    if (!buf) return NULL;
    const u8* src = (const u8*)(MEM + ptr + 4);
    size_t j = 0;
    for (u32 i = 0; i < len; i++) {
      u8 c = src[i];
      if (c < 0x80) {
        buf[j++] = (char)c;
      } else {
        buf[j++] = (char)(0xC0 | (c >> 6));
        buf[j++] = (char)(0x80 | (c & 0x3F));
      }
    }
    buf[j] = '\\0';
    *out_len = j;
    return buf;
  }
  if (v.type == ${wideType}) {
    // UTF-16 string -> UTF-8
    char* buf = (char*)malloc((size_t)len * 4 + 1);
    if (!buf) return NULL;
    const u16* src = (const u16*)(MEM + ptr + 4);
    size_t j = 0;
    for (u32 i = 0; i < len; i++) {
      u32 cp = src[i];
      if (cp >= 0xD800 && cp <= 0xDBFF && i + 1 < len) {
        u32 lo = src[i + 1];
        if (lo >= 0xDC00 && lo <= 0xDFFF) {
          cp = 0x10000 + (((cp - 0xD800) << 10) | (lo - 0xDC00));
          i++;
        }
      }
      if (cp < 0x80) {
        buf[j++] = (char)cp;
      } else if (cp < 0x800) {
        buf[j++] = (char)(0xC0 | (cp >> 6));
        buf[j++] = (char)(0x80 | (cp & 0x3F));
      } else if (cp < 0x10000) {
        buf[j++] = (char)(0xE0 | (cp >> 12));
        buf[j++] = (char)(0x80 | ((cp >> 6) & 0x3F));
        buf[j++] = (char)(0x80 | (cp & 0x3F));
      } else {
        buf[j++] = (char)(0xF0 | (cp >> 18));
        buf[j++] = (char)(0x80 | ((cp >> 12) & 0x3F));
        buf[j++] = (char)(0x80 | ((cp >> 6) & 0x3F));
        buf[j++] = (char)(0x80 | (cp & 0x3F));
      }
    }
    buf[j] = '\\0';
    *out_len = j;
    return buf;
  }
  *out_len = 0;
  return strdup("{}");
}

static jsval paseo_utf8_to_jsval(const char* src, size_t byte_len) {
  int ascii = 1;
  for (size_t i = 0; i < byte_len; i++) {
    if (((unsigned char)src[i]) >= 0x80) {
      ascii = 0;
      break;
    }
  }
  if (ascii) {
    u32 s = porf_bstr_new((u32)byte_len);
    memcpy(MEM + s + 4, src, byte_len);
    return porf_box((f64)s, ${bstrType});
  }
  // Decode UTF-8 to UTF-16 code units (BMP + surrogate pairs for emojis).
  u16* units = (u16*)malloc((byte_len + 1) * sizeof(u16));
  if (!units) {
    u32 s = porf_bstr_new(0);
    return porf_box((f64)s, ${bstrType});
  }
  size_t ulen = 0;
  size_t i = 0;
  while (i < byte_len) {
    u32 b0 = (unsigned char)src[i];
    u32 cp = 0xFFFD;
    if (b0 < 0x80) {
      cp = b0;
      i += 1;
    } else if ((b0 & 0xE0) == 0xC0 && i + 1 < byte_len) {
      u32 b1 = (unsigned char)src[i + 1];
      if ((b1 & 0xC0) == 0x80) {
        cp = ((b0 & 0x1F) << 6) | (b1 & 0x3F);
        i += 2;
      } else {
        i += 1;
      }
    } else if ((b0 & 0xF0) == 0xE0 && i + 2 < byte_len) {
      u32 b1 = (unsigned char)src[i + 1];
      u32 b2 = (unsigned char)src[i + 2];
      if ((b1 & 0xC0) == 0x80 && (b2 & 0xC0) == 0x80) {
        cp = ((b0 & 0x0F) << 12) | ((b1 & 0x3F) << 6) | (b2 & 0x3F);
        i += 3;
      } else {
        i += 1;
      }
    } else if ((b0 & 0xF8) == 0xF0 && i + 3 < byte_len) {
      u32 b1 = (unsigned char)src[i + 1];
      u32 b2 = (unsigned char)src[i + 2];
      u32 b3 = (unsigned char)src[i + 3];
      if ((b1 & 0xC0) == 0x80 && (b2 & 0xC0) == 0x80 && (b3 & 0xC0) == 0x80) {
        cp = ((b0 & 0x07) << 18) | ((b1 & 0x3F) << 12) | ((b2 & 0x3F) << 6) | (b3 & 0x3F);
        i += 4;
      } else {
        i += 1;
      }
    } else {
      i += 1;
    }
    if (cp <= 0xFFFF) {
      units[ulen++] = (u16)cp;
    } else if (cp <= 0x10FFFF) {
      cp -= 0x10000;
      units[ulen++] = (u16)(0xD800 + (cp >> 10));
      units[ulen++] = (u16)(0xDC00 + (cp & 0x3FF));
    } else {
      units[ulen++] = 0xFFFD;
    }
  }
  u32 s = porf_alloc(4 + (u32)(ulen * 2), ${wideType});
  *(u32*)(MEM + s) = (u32)ulen;
  memcpy(MEM + s + 4, units, ulen * 2);
  free(units);
  return porf_box((f64)s, ${wideType});
}

// Porffor ends the process on an error that nothing catches, and the process is the whole app.
#define PASEO_TRY(ok, statement) do { \
  porf_try_depth++; \
  if (_setjmp(porf_try_ensure()[porf_try_depth - 1]) == 0) { \
    statement; \
    porf_try_depth--; \
    (ok) = 1; \
  } else { \
    porf_try_depth--; \
    (ok) = 0; \
  } \
} while (0)

static void paseo_report_uncaught(void) {
  volatile int ok = 0;
  PASEO_TRY(ok, (void)${uncaughtFnSym}(JV_UNDEFINED, JV_UNDEFINED, porf_exception));
  if (!ok) fprintf(stderr, "Plugin error could not be shown\\n");
}

static void paseo_run_jobs(void) {
${runJobsSym ? `  // Each error leaves the jobs after it. The next run goes on with what is left after so many.
  for (volatile int errors = 0; errors < 100; errors++) {
    volatile int ok = 0;
    PASEO_TRY(ok, (void)${runJobsSym}());
    if (ok) return;
    paseo_report_uncaught();
  }` : ""}
}

PASEO_PLUGIN_EXPORT
int paseo_plugin_eval(const char* input_json, char** out_ptr, size_t* out_len) {
  if (!out_ptr || !out_len) return -1;
  const char* in_str = input_json ? input_json : "{}";
  size_t in_len = strlen(in_str);
  volatile int stack_anchor = 0;
  porf_c_stack_top = (void*)&stack_anchor;
  volatile int ok = 0;
  if (paseo_porf_initialized == 0) {
    paseo_porf_initialized = -1;
    char* argv_init[2] = { (char*)"plugin", NULL };
    PASEO_TRY(ok, { porf_init(1, argv_init); porf_start(); });
    if (ok) paseo_porf_initialized = 1;
  }
  // Its own code failed to load, so none of its functions can run.
  if (paseo_porf_initialized < 0) return -3;
  PASEO_TRY(ok, (void)${prepareFnSym}(JV_UNDEFINED, JV_UNDEFINED, paseo_utf8_to_jsval(in_str, in_len)));
  if (!ok) paseo_report_uncaught();
  paseo_run_jobs();
  volatile jsval res = JV_UNDEFINED;
  PASEO_TRY(ok, res = ${renderFnSym}(JV_UNDEFINED, JV_UNDEFINED));
  if (!ok) return -4;
  paseo_run_jobs();
${dirtyFnSym ? `  for (volatile int round = 0; round < 3; round++) {
    volatile int again = 0;
    PASEO_TRY(ok, again = ${dirtyFnSym}(JV_UNDEFINED, JV_UNDEFINED).val != 0);
    if (!ok || !again) break;
    PASEO_TRY(ok, res = ${renderFnSym}(JV_UNDEFINED, JV_UNDEFINED));
    if (!ok) return -4;
    paseo_run_jobs();
  }` : ""}
  size_t len = 0;
  char* buf = paseo_jsval_to_utf8(res, &len);
  if (!buf) return -2;
  *out_ptr = buf;
  *out_len = len;
  return 0;
}

PASEO_PLUGIN_EXPORT
void paseo_plugin_free(char* ptr) {
  free(ptr);
}
`;
  fs.writeFileSync(wrappedC, cHeader + patchedPorfC + cFooter);

  // 4. Compile C -> shared library (.so / .dll / .dylib). Optimize for size with dead-section GC and stripped symbols.
  // Porffor uses wrapping integer arithmetic. Zig checks signed overflow by default at -O0.
  const opt = process.env.PORFFOR_PLUGIN_OPT || "-Oz";
  const absOut = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });

  const needsSsl = /\b(?:X509_|SSL_|EVP_|CRYPTO_|RAND_|BIO_)/.test(porfC);
  const needsUv = /\buv_/.test(porfC);
  const commonFlags = [
    "-fwrapv",
    "-fno-exceptions",
    ...(target.os === "windows" ? [] : ["-fno-unwind-tables", "-fno-asynchronous-unwind-tables"]),
    "-fno-ident",
    "-g0",
    "-fvisibility=hidden",
    "-ffunction-sections",
    "-fdata-sections",
    opt,
    "-w",
  ];

  let cc;
  let ccPrefix = [];
  let targetFlags = [];
  let linkArgs = [];

  if (target.os === "linux") {
    const zigArch = target.arch === "arm64" ? "aarch64" : "x86_64";
    const cross = process.platform !== "linux" || (process.arch === "arm64" ? "arm64" : "x64") !== target.arch;
    const useZig = portable || cross;
    cc = useZig ? (process.env.ZIG || "zig") : findCc(["cc", "gcc", "clang"]);
    if (useZig) {
      ccPrefix = [
        "cc",
        "-target",
        `${zigArch}-linux-gnu.2.28`,
        "-mcpu=baseline",
        "-fno-sanitize=all",
        ...(opt === "-Oz" ? ["-Xclang", "-Oz"] : []),
      ];
    }
    targetFlags = ["-s", "-shared", "-fPIC"];
    linkArgs = [
      "-Wl,--gc-sections",
      "-Wl,--hash-style=gnu",
      "-Wl,--no-undefined",
      "-Wl,--as-needed",
      "-lm",
    ];
    if (!useZig) {
      try {
        execFileSync(cc, ["-fuse-ld=lld", "-Wl,--icf=safe", "-Wl,--version", "-o", "/dev/null"], {
          stdio: "ignore",
        });
        linkArgs.unshift("-fuse-ld=lld", "-Wl,--icf=safe");
      } catch {}
    }
  } else if (target.os === "windows") {
    const cross = process.platform !== "win32";
    if (cross) {
      cc = process.env.ZIG || "zig";
      ccPrefix = [
        "cc",
        "-target",
        "x86_64-windows-gnu",
        "-mcpu=baseline",
        "-fno-sanitize=all",
        ...(opt === "-Oz" ? ["-Xclang", "-Oz"] : []),
      ];
    } else {
      cc = findCc(["clang"]);
      if (portable) {
        ccPrefix = ["-march=x86-64", "-mtune=generic"];
      }
    }
    targetFlags = ["-s", "-shared"];
    linkArgs = [
      "-Wl,--gc-sections",
      "-lm",
      "-lbcrypt",
      "-lws2_32",
      "-ladvapi32",
      // Match the server runtime. MinGW supplies clock_gettime64 in winpthreads.
      ...(cross ? [] : ["-Wl,-Bstatic", "-lpthread", "-Wl,-Bdynamic"]),
    ];
  } else if (target.os === "darwin") {
    const darwinArch = target.arch === "arm64" ? "arm64" : "x86_64";
    cc = findCc(["clang"]);
    if (portable) {
      ccPrefix = [
        "-mmacosx-version-min=13.0",
        "-arch",
        darwinArch,
        ...(target.arch === "x64" ? ["-march=x86-64", "-mtune=generic"] : []),
      ];
    }
    targetFlags = ["-dynamiclib", "-fPIC"];
    linkArgs = ["-Wl,-dead_strip", "-Wl,-x", "-lm"];
  } else {
    throw new Error(`Unsupported target OS: ${target.os}`);
  }

  if (needsSsl) {
    linkArgs.push("-lssl", "-lcrypto");
  }
  if (needsUv) {
    linkArgs.push("-luv");
  }

  execFileSync(
    cc,
    [
      ...ccPrefix,
      ...commonFlags,
      ...targetFlags,
      wrappedC,
      ...linkArgs,
      "-o",
      absOut,
    ],
    { stdio: "inherit" },
  );

  // hexu-ui compares this time with the one of this script, which can change during the build.
  fs.utimesSync(absOut, startedAt, startedAt);
  const stat = fs.statSync(absOut);
  console.log(`Built ${absOut} (${(stat.size / 1024).toFixed(1)} KB)`);
} catch (error) {
  const reason = error.signal || (error.status == null ? error.message : `exit code ${error.status}`);
  console.error(`Plugin build failed: ${reason}`);
  process.exitCode = 1;
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
