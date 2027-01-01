#!/usr/bin/env node
/**
 * Experimental: precompile a real Paseo client plugin (.tsx/.ts/.js) through Porffor
 * into a Linux shared library (.so) that `native/hexu-ui` loads via `dlopen`
 * with zero embedded JS engine.
 *
 * Usage:
 *   node scripts/build-porffor-plugin-so.mjs <plugin entry> <output.so> [--portable]
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const startedAt = new Date();
const [, , inputPath, outputPath] = process.argv;
if (!inputPath || !outputPath) {
  console.error("Usage: node scripts/build-porffor-plugin-so.mjs <input.tsx> <output.so> [--portable]");
  process.exit(1);
}

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const paseoDir = path.resolve(process.env.HEXU_PASEO_DIR || path.join(repoRoot, "..", "hexu-paseo"));

function findPorfforEntry() {
  if (process.env.PORF_ENTRY && fs.existsSync(process.env.PORF_ENTRY)) {
    return process.env.PORF_ENTRY;
  }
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
    if (dirs.length > 0) return dirs[0].full;
  }
  throw new Error("Could not locate Porffor under .scratch/porffor/. Run `make porffor-compiler` first.");
}

function findEsbuild() {
  const candidates = [
    path.join(paseoDir, "node_modules", ".bin", "esbuild"),
    path.join(repoRoot, "work", "paseo", "node_modules", ".bin", "esbuild"),
    "esbuild",
  ];
  for (const bin of candidates) {
    try {
      execFileSync(bin, ["--version"], { stdio: "ignore" });
      return bin;
    } catch {}
  }
  throw new Error(`esbuild not found in PATH or ${path.join(paseoDir, "node_modules", ".bin", "esbuild")}`);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-porf-so-"));

try {
  const hostDir = path.join(repoRoot, "scripts", "plugin-host");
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
  const porfEntry = findPorfforEntry();
  const rawPorfC = path.join(tmpDir, "porf_raw.c");
  const rawFd = fs.openSync(rawPorfC, "w");
  try {
    execFileSync(
      process.execPath,
      ["--experimental-import-text", porfEntry, "c", "--compress-data", bundleJs],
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
  const cHeader = `
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#define main paseo_porf_main
#define __executable_start __ehdr_start
`;
  const cFooter = `
#undef main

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

__attribute__((visibility("default")))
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

__attribute__((visibility("default")))
void paseo_plugin_free(char* ptr) {
  free(ptr);
}
`;
  fs.writeFileSync(wrappedC, cHeader + porfC + cFooter);

  // 4. Compile C -> shared library (.so). Optimize for size with dead-section GC and stripped symbols.
  // Porffor uses wrapping integer arithmetic. Zig checks signed overflow by default at -O0.
  const portable = process.argv[4] === "--portable";
  const cc = portable ? "zig" : process.env.CC || "cc";
  const opt = process.env.PORFFOR_PLUGIN_OPT || "-Oz";
  const absOut = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  const linkArgs = [
    "-Wl,--gc-sections",
    "-Wl,--hash-style=gnu",
    "-Wl,--no-undefined",
    "-Wl,--as-needed",
    "-lm",
  ];
  if (!portable) {
    try {
      execFileSync(cc, ["-fuse-ld=lld", "-Wl,--icf=safe", "-Wl,--version", "-o", "/dev/null"], {
        stdio: "ignore",
      });
      linkArgs.unshift("-fuse-ld=lld", "-Wl,--icf=safe");
    } catch {}
  }
  if (/\b(?:X509_|SSL_|EVP_|CRYPTO_|RAND_|BIO_)/.test(porfC)) {
    linkArgs.push("-lssl", "-lcrypto");
  }
  if (/\buv_/.test(porfC)) {
    linkArgs.push("-luv");
  }
  execFileSync(
    cc,
    [
      ...(portable
        ? [
            "cc",
            "-target",
            "x86_64-linux-gnu.2.28",
            "-mcpu=baseline",
            "-fno-sanitize=all",
            ...(opt === "-Oz" ? ["-Xclang", "-Oz"] : []),
          ]
        : []),
      "-fwrapv",
      "-fno-exceptions",
      "-fno-unwind-tables",
      "-fno-asynchronous-unwind-tables",
      "-fno-ident",
      "-g0",
      "-s",
      "-shared",
      "-fPIC",
      "-fvisibility=hidden",
      "-ffunction-sections",
      "-fdata-sections",
      opt,
      "-w",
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
