// Run after staging so hashes cover the exact files hexu installs.
// Precompiles both:
//   1. Client UI AOT shared libraries into `<release>/aot-plugins/` (.so / .dll / .dylib + .sha256)
//   2. Server native sidecar executables into `<release>/plugin-runtime/prebuilt/` (.plugin / .plugin.exe)
import { execFileSync, spawn, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism, homedir, totalmem } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildOrRestore, restorePlugin, type PluginArtifactCache } from "./plugin-precompile-cache.ts";

const builder = fileURLToPath(new URL("./build-porffor-plugin-so.mjs", import.meta.url));
const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const clientEntries = [
  "index.hexu.tsx",
  "index.hexu.ts",
  "index.client.tsx",
  "index.client.ts",
  "index.client.jsx",
  "index.client.js",
];
const serverEntries = ["index.server.ts", "index.server.tsx"];

// Matches SERVER_HOST_MODULES in hexu-paseo/packages/server/src/server/plugins/compiler-esbuild.ts.
const SERVER_HOST_MODULES = [
  "@getpaseo/plugin",
  "@getpaseo/plugin/client",
  "@getpaseo/plugin/client/react-native",
  "@getpaseo/plugin/client/ui",
  "@getpaseo/plugin/server",
  "@getpaseo/plugin/server/acp",
  "@getpaseo/plugin/server/provider",
  "@getpaseo/plugin/server/usage",
  "zod",
];

export interface PluginBuildTarget {
  os: "linux" | "windows" | "macos";
  arch: "x86_64" | "aarch64";
  ext: "so" | "dll" | "dylib";
  exe: "" | ".exe";
  platform: NodeJS.Platform;
}

export function resolvePluginTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): PluginBuildTarget {
  if (platform === "linux" && arch === "x64") {
    return { os: "linux", arch: "x86_64", ext: "so", exe: "", platform };
  }
  if (platform === "linux" && arch === "arm64") {
    return { os: "linux", arch: "aarch64", ext: "so", exe: "", platform };
  }
  if (platform === "win32" && arch === "x64") {
    return { os: "windows", arch: "x86_64", ext: "dll", exe: ".exe", platform };
  }
  if (platform === "darwin" && arch === "arm64") {
    return { os: "macos", arch: "aarch64", ext: "dylib", exe: "", platform };
  }
  if (platform === "darwin" && arch === "x64") {
    return { os: "macos", arch: "x86_64", ext: "dylib", exe: "", platform };
  }
  throw new Error(`Unsupported platform/arch for plugin precompilation: ${platform}/${arch}`);
}

function sha256(path: string) {
  return createHash("sha256").update(readFileSync(path)).digest();
}

// Match hexu-ui manager::plugin_digest. Each UTF-8 path ends in NUL and precedes a fixed-size digest.
export function sourceHash(root: string): string {
  const hash = createHash("sha256");
  function visit(prefix: string) {
    const files = readdirSync(join(root, prefix), { withFileTypes: true });
    files.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
    for (const file of files) {
      const path = prefix + file.name;
      if (path === ".hexu-bundled") continue;
      if (file.isDirectory()) {
        hash.update(`D:${path}\0`);
        visit(path + "/");
      } else if (file.isFile()) hash.update(`F:${path}\0`).update(sha256(join(root, path)));
      else throw new Error(`Unsupported plugin file: ${path}`);
    }
  }
  visit("");
  return hash.digest("hex");
}

function findDshClientEntry(dir: string): string | null {
  const pkgPath = join(dir, "package.json");
  if (!existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
    const dsh = pkg.dsh as Record<string, unknown> | undefined;
    if (!dsh || typeof dsh.client !== "object" || dsh.client === null || Array.isArray(dsh.client)) {
      return null;
    }
    const exportsField = pkg.exports as Record<string, unknown> | undefined;
    const clientExport = exportsField?.["./client"];
    const rel =
      typeof clientExport === "string"
        ? clientExport
        : typeof (clientExport as Record<string, unknown> | undefined)?.default === "string"
          ? ((clientExport as Record<string, unknown>).default as string)
          : null;
    if (!rel || isAbsolute(rel)) return null;
    const segments = rel.split(/[\\/]/);
    if (segments.some((seg) => seg === "..")) return null;
    const entry = join(dir, rel);
    return existsSync(entry) ? entry : null;
  } catch {
    return null;
  }
}

function findHeadlessActionEntry(dir: string): string | null {
  if (!existsSync(join(dir, "index.server.ts"))) return null;
  const manifestPath = join(dir, "paseo-plugin.json");
  if (!existsSync(manifestPath)) return null;
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    const actions = manifest.managerActions;
    if (!actions || typeof actions !== "object" || Array.isArray(actions)) return null;
    const hasPublicRpc = Object.values(actions as Record<string, Record<string, unknown>>).some(
      (action) => action?.rpc === true && action?.hidden !== true,
    );
    return hasPublicRpc ? manifestPath : null;
  } catch {
    return null;
  }
}

function declaresWasm(dir: string): boolean {
  const path = join(dir, "paseo-plugin.json");
  return existsSync(path) && Object.hasOwn(JSON.parse(readFileSync(path, "utf8")), "wasm");
}

// Match hexu-ui plugin_aot::find_client_entry precedence.
export function findClientEntry(dir: string): string | null {
  if (declaresWasm(dir)) return null;
  for (const name of clientEntries) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return findDshClientEntry(dir) ?? findHeadlessActionEntry(dir);
}

export function findServerEntry(dir: string): string | null {
  if (declaresWasm(dir)) return null;
  for (const name of serverEntries) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function clientLibraryName(
  id: string,
  digest: string,
  target: PluginBuildTarget = resolvePluginTarget(),
): string {
  return `${id}.v1-${target.os}-${target.arch}-${digest}.${target.ext}`;
}

// Match nativePluginExecutableName in hexu-paseo/packages/server/src/server/plugins/compiler-native.ts.
export function nativeServerExecutableName(
  revision: string,
  bundle: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const exe = platform === "win32" ? ".exe" : "";
  const key = createHash("sha256").update(revision).update("\0").update(bundle).digest("hex");
  return `${key.slice(0, 32)}.plugin${exe}`;
}

function runCompiler(args: string[], options: SpawnOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { ...options, stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Plugin compiler failed (${signal ?? code}): ${args.join(" ")}`));
    });
  });
}

function compileClient(entry: string, output: string) {
  return runCompiler([builder, entry, output, "--portable"], {
    env: { ...process.env, PORFFOR_BUNDLE_ONLY: "0" },
  });
}

function defaultJobs(): number {
  const cpus = availableParallelism();
  const memory = process.constrainedMemory?.() || totalmem();
  return Math.max(1, Math.min(4, Math.floor(cpus / 2), Math.floor(memory / (4 * 1024 ** 3))));
}

async function runWorkers<T>(
  items: T[],
  jobs: number,
  work: (item: T, worker: number) => Promise<void>,
): Promise<void> {
  const pending = items.values();
  let failed = false;
  async function worker(index: number) {
    for (const item of pending) {
      if (failed) return;
      try {
        await work(item, index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(jobs, items.length) }, (_, index) => worker(index)),
  );
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
}

type PluginKind = "client" | "server";
type PluginJob = { id: string; client: boolean; server: boolean };

interface PrecompileOptions {
  jobs?: number;
  cache?: PluginArtifactCache;
  selection?: PluginJob;
  dirty?: Map<string, PluginJob>;
  requireCacheHit?: boolean;
}

async function precompileArtifact(
  options: PrecompileOptions,
  id: string,
  kind: PluginKind,
  key: string,
  output: string,
  build: () => void | Promise<void>,
): Promise<boolean> {
  if (options.dirty) {
    if (restorePlugin(options.cache, key, output)) return true;
    const job = options.dirty.get(id) ?? { id, client: false, server: false };
    job[kind] = true;
    options.dirty.set(id, job);
    return false;
  }

  const started = performance.now();
  const restored = await buildOrRestore(options.cache, key, output, () => {
    if (options.requireCacheHit) throw new Error(`Missing or invalid shard cache entry for ${kind} plugin ${id}`);
    return build();
  });
  console.log(`${kind === "client" ? "Client" : "Server"} plugin ${id}: ${restored ? "cache hit" : "compiled"} in ${((performance.now() - started) / 1000).toFixed(2)}s`);
  return true;
}

export async function precompileBundledPlugins(
  release: string,
  build: (entry: string, output: string) => void | Promise<void> = compileClient,
  target: PluginBuildTarget = resolvePluginTarget(),
  options: PrecompileOptions = {},
): Promise<string[]> {
  const plugins = join(release, "plugins");
  const out = join(release, "aot-plugins");
  mkdirSync(out, { recursive: true });
  const entries = readdirSync(plugins).sort().flatMap((id) => {
    const dir = join(plugins, id);
    const entry = findClientEntry(dir);
    return entry ? [{ id, dir, entry }] : [];
  });
  const selection = options.selection;
  const assigned = selection ? entries.filter(({ id }) => selection.client && selection.id === id) : entries;
  await runWorkers(assigned, options.jobs ?? defaultJobs(), async ({ id, dir, entry }) => {
    const digest = sourceHash(dir);
    const key = clientLibraryName(id, digest, target);
    const library = join(out, key);
    if (await precompileArtifact(options, id, "client", `client:${key}`, library, () => build(entry, library))) {
      writeFileSync(library + ".sha256", sha256(library).toString("hex") + "\n");
    }
  });
  return assigned.map(({ id }) => id);
}

function loadEsbuildApi(runtimeDir: string) {
  const paseoDir = resolve(process.env.HEXU_PASEO_DIR || join(repoRoot, "..", "hexu-paseo"));
  const exe = process.platform === "win32" ? ".exe" : "";
  const runtimeEsbuild = join(runtimeDir, `esbuild${exe}`);
  const prev = process.env.ESBUILD_BINARY_PATH;
  if (existsSync(runtimeEsbuild)) {
    process.env.ESBUILD_BINARY_PATH = runtimeEsbuild;
  }
  try {
    // The daemon's esbuild, which plugin-runtime ships. The repository root has another version.
    const req = createRequire(join(paseoDir, "packages", "server", "package.json"));
    return req(process.env.HEXU_ESBUILD_API_PATH || "esbuild") as typeof import("esbuild");
  } finally {
    if (prev === undefined) delete process.env.ESBUILD_BINARY_PATH;
    else process.env.ESBUILD_BINARY_PATH = prev;
  }
}

// Match compileTarget(..., "server") in hexu-paseo/packages/server/src/server/plugins/compiler-build.ts.
export async function bundleServerEntry(entryPath: string, runtimeDir: string): Promise<string> {
  const esbuild = loadEsbuildApi(runtimeDir);
  const pluginDirectory = realpathSync.native(resolve(entryPath, ".."));
  const result = await esbuild.build({
    absWorkingDir: pluginDirectory,
    entryPoints: [realpathSync.native(entryPath)],
    bundle: true,
    format: "esm",
    jsx: "automatic",
    loader: { ".svg": "text" },
    platform: "node",
    target: "node20",
    external: SERVER_HOST_MODULES,
    metafile: true,
    logLevel: "silent",
    treeShaking: true,
    write: false,
  });
  const output = result.outputFiles?.[0]?.text;
  if (!output) {
    throw new Error(`Server plugin bundle produced no output for ${entryPath}`);
  }
  return output;
}

function findPorfforEntry(): string {
  if (process.env.PORF_ENTRY && existsSync(process.env.PORF_ENTRY)) {
    return process.env.PORF_ENTRY;
  }
  const base = join(repoRoot, ".scratch", "porffor");
  if (existsSync(base)) {
    const dirs = readdirSync(base)
      .map((name) => join(base, name, "runtime", "index.js"))
      .filter((full) => existsSync(full));
    if (dirs.length > 0) return dirs[0]!;
  }
  throw new Error("Could not locate Porffor under .scratch/porffor/. Set PORF_ENTRY or run `make porffor-compiler`.");
}

async function compileServerWithPorffor(
  bundle: string,
  runtimeDir: string,
  workDir: string,
  outputPath: string,
  platform: NodeJS.Platform,
  jobs: number,
): Promise<void> {
  const isWin = platform === "win32";
  const exe = isWin ? ".exe" : "";
  const porfEntry = findPorfforEntry();

  const dependencies = join(workDir, ".cache", "porffor", "deps");
  if (!existsSync(dependencies)) {
    mkdirSync(join(workDir, ".cache", "porffor"), { recursive: true });
    cpSync(join(runtimeDir, "porffor-deps"), dependencies, { recursive: true });
  }
  const nodeModulesLink = join(workDir, "node_modules");
  if (!existsSync(nodeModulesLink)) {
    symlinkSync(join(runtimeDir, "sdk", "node_modules"), nodeModulesLink, isWin ? "junction" : "dir");
  }
  writeFileSync(join(workDir, "plugin.mjs"), bundle);
  const runner = join(runtimeDir, "sdk", "packages", "server", "src", "server", "plugins", "native-plugin.ts");
  writeFileSync(
    join(workDir, "entry.mjs"),
    `import contribute from "./plugin.mjs";\nimport { runNativePlugin } from ${JSON.stringify(runner)};\nrunNativePlugin(contribute);\n`,
  );

  const tempOut = join(workDir, `plugin${exe}`);
  rmSync(tempOut, { force: true });
  const nodeArgs = [
    "--max-old-space-size=8192",
    ...(isWin ? [] : ["--stack-size=4096"]),
    "--experimental-import-text",
    porfEntry,
    "native",
    "-Oz",
    "-s",
    `-j=${jobs}`,
    "--compress-data",
    "entry.mjs",
    "-o",
    tempOut,
  ];
  await runCompiler(nodeArgs, {
    cwd: workDir,
    env: {
      ...process.env,
      HOME: workDir,
      USERPROFILE: workDir,
      TMPDIR: workDir,
      ...(isWin ? { TMP: workDir, TEMP: workDir } : {}),
    },
  });
  if (!isWin) chmodSync(tempOut, 0o755);
  // Not a rename: the temporary folder can be on another drive, as on GitHub's Windows runners.
  copyFileSync(tempOut, outputPath);
}

export interface ServerPrecompileOptions extends PrecompileOptions {
  target?: PluginBuildTarget;
  bundleServer?: (entryPath: string, runtimeDir: string) => Promise<string>;
  compileServer?: (
    bundle: string,
    runtimeDir: string,
    workDir: string,
    outputPath: string,
    platform: NodeJS.Platform,
    jobs: number,
  ) => void | Promise<void>;
}

export async function precompileBundledServerPlugins(
  release: string,
  options: ServerPrecompileOptions = {},
): Promise<string[]> {
  const target = options.target ?? resolvePluginTarget();
  const bundleServer = options.bundleServer ?? bundleServerEntry;
  const compileServer = options.compileServer ?? compileServerWithPorffor;
  const pluginsDir = join(release, "plugins");
  const runtimeDir = join(release, "plugin-runtime");
  const revisionPath = join(runtimeDir, "revision");
  if (!existsSync(revisionPath)) {
    throw new Error(`Missing plugin-runtime/revision in ${release}`);
  }
  const revision = readFileSync(revisionPath, "utf8");
  const prebuiltDir = join(runtimeDir, "prebuilt");
  mkdirSync(prebuiltDir, { recursive: true });

  const ids: string[] = [];
  const bundles = new Map<string, { id: string; bundle: string; output: string }>();
  for (const id of readdirSync(pluginsDir).sort()) {
    const entry = findServerEntry(join(pluginsDir, id));
    if (!entry) continue;
    const bundle = await bundleServer(entry, runtimeDir);
    const fileName = nativeServerExecutableName(revision, bundle, target.platform);
    const output = join(prebuiltDir, fileName);
    if ((options.requireCacheHit || !existsSync(output)) && !bundles.has(fileName)) bundles.set(fileName, { id, bundle, output });
    ids.push(id);
  }
  // Partition after deduplication so identical bundles always have one owner.
  const selection = options.selection;
  const assigned = [...bundles.values()].filter(({ id }) => !selection || (selection.server && selection.id === id));
  const requestedBudget = Number(process.env.PORFFOR_JOBS);
  const budget = Number.isSafeInteger(requestedBudget) && requestedBudget > 0
    ? requestedBudget
    : Math.min(8, availableParallelism());
  const workers = Math.max(1, Math.min(options.jobs ?? 1, assigned.length, budget));
  const jobsPerWorker = Math.max(1, Math.floor(budget / workers));
  const workDir = mkdtempSync(join(prebuiltDir, ".work-"));
  try {
    await runWorkers(assigned, workers, async ({ id, bundle, output }, worker) => {
      const digest = createHash("sha256").update(bundle).digest("hex");
      await precompileArtifact(options, id, "server", `server:${digest}`, output, () =>
        compileServer(bundle, runtimeDir, join(workDir, String(worker)), output, target.platform, jobsPerWorker),
      );
    });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
  return selection ? assigned.map(({ id }) => id) : ids;
}

export function buildSharedBoardHelper(release: string, pluginSources: string) {
  if (!existsSync(join(release, "plugins", "shared-board", "paseo-plugin.json"))) return;
  const target = resolvePluginTarget();
  const folder = join(release, "plugin-runtime", "prebuilt");
  const output = join(folder, "hexu-shared-board" + target.exe);
  mkdirSync(folder, { recursive: true });
  execFileSync("go", ["build", "-mod=readonly", "-buildvcs=false", "-trimpath", "-ldflags=-s -w", "-o", output, "."], {
    cwd: join(pluginSources, "shared-board", "transport"),
    env: { ...process.env, CGO_ENABLED: "0", GOWORK: "off",
      GOOS: target.os === "macos" ? "darwin" : target.os, GOARCH: target.arch === "aarch64" ? "arm64" : "amd64" },
    stdio: "inherit",
  });
  if (!target.exe) chmodSync(output, 0o755);
  console.log("built hexu-shared-board for " + target.os + "/" + target.arch);
}

async function main() {
  const releaseArg = process.argv[2];
  if (!releaseArg) throw new Error("usage: precompile-bundled-plugins.ts <staged-release>");
  const release = resolve(releaseArg);
  const target = resolvePluginTarget();
  const clientJobs = configuredJobs(process.env.HEXU_PLUGIN_JOBS, defaultJobs());
  const serverJobs = configuredJobs(process.env.HEXU_SERVER_PLUGIN_JOBS, 1);
  const revision = join(release, "plugin-runtime", "revision");
  const hasRuntime = existsSync(revision);
  const cache = hasRuntime ? pluginCache(release, target, readFileSync(revision, "utf8")) : undefined;
  const plan = process.env.HEXU_PLUGIN_PLAN === "1";
  const selectedJob = process.env.HEXU_PLUGIN_JOB;
  const selection = selectedJob ? JSON.parse(selectedJob) as PluginJob : undefined;
  if ((plan || selection) && !cache) throw new Error("Plugin planning and sharding require a usable cache");
  const dirty = plan ? new Map<string, PluginJob>() : undefined;
  const requireCacheHit = process.env.HEXU_PLUGIN_CACHE_ONLY === "1";
  const options = { cache, selection, dirty, requireCacheHit };
  const started = performance.now();
  const clients = await precompileBundledPlugins(release, compileClient, target, { ...options, jobs: clientJobs });
  let servers: string[] = [];
  if (hasRuntime) {
    if (!plan && !selection) {
      const sources = process.argv[3] || process.env.HEXU_PLUGINS_DIR || join(repoRoot, "..", "hexu", "plugins");
      buildSharedBoardHelper(release, resolve(sources));
    }
    servers = await precompileBundledServerPlugins(release, { ...options, jobs: serverJobs, target });
  }
  if (selection && (selection.client !== (clients.length === 1) || selection.server !== (servers.length === 1))) {
    throw new Error(`Plugin plan changed for ${selection.id}`);
  }
  const elapsed = ((performance.now() - started) / 1000).toFixed(2);
  if (dirty) {
    const output = process.env.GITHUB_OUTPUT;
    if (!output) throw new Error("Plugin planning requires GITHUB_OUTPUT");
    appendFileSync(output, `matrix=${JSON.stringify([...dirty.values()])}\ncount=${dirty.size + 1}\n`);
    console.log(`Plugin plan: ${dirty.size} dirty plugins in ${elapsed}s`);
  } else {
    console.log(`precompiled ${clients.length} bundled client plugins: ${clients.join(", ")}`);
    console.log(`precompiled ${servers.length} bundled server plugins: ${servers.join(", ")}`);
    console.log(`Bundled plugin precompilation: ${elapsed}s (client workers: ${clientJobs}, server workers: ${serverJobs})`);
  }
}

function configuredJobs(value: string | undefined, fallback: number): number {
  const requested = Number(value);
  return Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, availableParallelism()) : fallback;
}

function pluginCache(release: string, target: PluginBuildTarget, revision: string): PluginArtifactCache | undefined {
  const root = process.env.HEXU_PLUGIN_CACHE_DIR ?? join(homedir(), ".cache", "hexu-server", "plugins");
  if (!root) return undefined;
  try {
    const versionOf = (program: string, args = ["--version"]) =>
      execFileSync(program, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const compiler = target.os === "linux"
      ? versionOf(process.env.ZIG || "zig", ["version"])
      : versionOf(process.env.CC || "clang");
    const platformInputs = target.os === "windows"
      ? versionOf("pkg-config", ["--modversion", "libuv", "openssl", "libzstd", "libbrotlienc", "libbrotlidec", "zlib", "sqlite3"])
      : target.os === "macos" ? versionOf("xcrun", ["--show-sdk-version"]) : "";
    const repoFiles = [
      "Makefile",
      "porffor-revision",
      "scripts/zig-cc.sh",
      "scripts/static-libs.sh",
      "scripts/build-porffor-plugin-so.mjs",
      "scripts/precompile-bundled-plugins.ts",
      "scripts/plugin-precompile-cache.ts",
      "deps/pty/pty.c",
    ];
    const paseoDir = resolve(process.env.HEXU_PASEO_DIR || join(repoRoot, "..", "hexu-paseo"));
    const environment = [
      "CC_FLAGS", "CC_LIBS", "ZIG_TARGET", "PORFFOR_PLUGIN_OPT", "MACOSX_DEPLOYMENT_TARGET", "SDKROOT",
    ].map((key) => process.env[key]?.replaceAll(repoRoot, "$REPO") ?? "");
    const runtimeEsbuild = join(release, "plugin-runtime", `esbuild${target.exe}`);
    const inputs = [
      target, revision, process.version, compiler, platformInputs, environment,
      sourceHash(join(repoRoot, "scripts", "plugin-host")),
      sourceHash(join(repoRoot, "deps", "static")),
      sourceHash(join(repoRoot, "porffor", "patches")),
      ...repoFiles.map((relative) => sha256(join(repoRoot, relative)).toString("hex")),
      sha256(join(paseoDir, "package-lock.json")).toString("hex"),
      sha256(runtimeEsbuild).toString("hex"),
    ];
    if (process.env.ESBUILD_BINARY_PATH) {
      inputs.push(sha256(process.env.ESBUILD_BINARY_PATH).toString("hex"));
    }
    const fingerprint = createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
    return { root, fingerprint, previousRoot: process.env.HEXU_PLUGIN_CACHE_PREVIOUS };
  } catch (error) {
    console.warn(`Plugin cache unavailable: ${error}`);
    return undefined;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
