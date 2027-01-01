// Run after staging so hashes cover the exact files hexu installs.
// Precompiles both:
//   1. Client UI AOT shared libraries into `<release>/aot-plugins/` (.so / .dll / .dylib + .sha256)
//   2. Server native sidecar executables into `<release>/plugin-runtime/prebuilt/` (.plugin / .plugin.exe)
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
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
import { availableParallelism, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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

// Match hexu-ui plugin_aot::find_client_entry precedence.
export function findClientEntry(dir: string): string | null {
  for (const name of clientEntries) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return findDshClientEntry(dir) ?? findHeadlessActionEntry(dir);
}

export function findServerEntry(dir: string): string | null {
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

function compileClient(entry: string, output: string) {
  execFileSync(process.execPath, [builder, entry, output, "--portable"], {
    stdio: "inherit",
    env: { ...process.env, PORFFOR_BUNDLE_ONLY: "0" },
  });
}

export function precompileBundledPlugins(
  release: string,
  build: (entry: string, output: string) => void = compileClient,
  target: PluginBuildTarget = resolvePluginTarget(),
): string[] {
  const plugins = join(release, "plugins");
  const out = join(release, "aot-plugins");
  mkdirSync(out, { recursive: true });
  const built: string[] = [];
  for (const id of readdirSync(plugins).sort()) {
    const dir = join(plugins, id);
    const entry = findClientEntry(dir);
    if (!entry) continue;
    const key = clientLibraryName(id, sourceHash(dir), target);
    const library = join(out, key);
    build(entry, library);
    writeFileSync(library + ".sha256", sha256(library).toString("hex") + "\n");
    built.push(id);
  }
  return built;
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
    return req("esbuild") as typeof import("esbuild");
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

function compileServerWithPorffor(
  bundle: string,
  runtimeDir: string,
  workDir: string,
  outputPath: string,
  platform: NodeJS.Platform,
): void {
  const isWin = platform === "win32";
  const exe = isWin ? ".exe" : "";
  const porfEntry = findPorfforEntry();
  const jobs = process.env.PORFFOR_JOBS || String(Math.max(1, Math.min(8, availableParallelism())));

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
  execFileSync(process.execPath, nodeArgs, {
    cwd: workDir,
    stdio: "inherit",
    env: {
      ...process.env,
      HOME: workDir,
      USERPROFILE: workDir,
      TMPDIR: workDir,
    },
  });
  if (!isWin) chmodSync(tempOut, 0o755);
  // Not a rename: the temporary folder can be on another drive, as on GitHub's Windows runners.
  copyFileSync(tempOut, outputPath);
}

export interface ServerPrecompileOptions {
  target?: PluginBuildTarget;
  bundleServer?: (entryPath: string, runtimeDir: string) => Promise<string>;
  compileServer?: (bundle: string, runtimeDir: string, workDir: string, outputPath: string, platform: NodeJS.Platform) => void;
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

  const workDir = mkdtempSync(join(tmpdir(), "hexu-server-plugins-"));
  const built: string[] = [];
  try {
    for (const id of readdirSync(pluginsDir).sort()) {
      const dir = join(pluginsDir, id);
      const entry = findServerEntry(dir);
      if (!entry) continue;
      const bundle = await bundleServer(entry, runtimeDir);
      const fileName = nativeServerExecutableName(revision, bundle, target.platform);
      const output = join(prebuiltDir, fileName);
      if (!existsSync(output)) {
        compileServer(bundle, runtimeDir, workDir, output, target.platform);
      }
      built.push(id);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
  return built;
}

async function main() {
  const releaseArg = process.argv[2];
  if (!releaseArg) throw new Error("usage: precompile-bundled-plugins.ts <staged-release>");
  const release = resolve(releaseArg);
  const clients = precompileBundledPlugins(release);
  console.log(`precompiled ${clients.length} bundled client plugins: ${clients.join(", ")}`);
  if (existsSync(join(release, "plugin-runtime", "revision"))) {
    const servers = await precompileBundledServerPlugins(release);
    console.log(`precompiled ${servers.length} bundled server plugins: ${servers.join(", ")}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
