#!/usr/bin/env node
// Stages bundled Paseo plugins from `plugins/` into a release payload directory,
// keeping runtime source, manifests, icons and screenshots while omitting git metadata, tests and dev files.
//   stage-bundled-plugins.ts <src-dir> <dest-dir>
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { stageSubscriptionImport } from "./stage-subscription-import.ts";

const PLUGIN_ID_RE = /^[a-z][a-z0-9-]*$/;
const TOP_LEVEL_FILES = new Set([
  "paseo-plugin.json",
  "index.hexu.ts",
  "index.hexu.tsx",
  "index.client.ts",
  "index.client.tsx",
  "index.client.js",
  "index.client.jsx",
  "index.server.ts",
  "index.server.tsx",
  "package.json",
  "LICENSE",
  "OVERVIEW.md",
]);
const OVERVIEW_LOCALE_RE = /^OVERVIEW\.[A-Za-z0-9_-]+\.md$/;
const CODE_DIRS = ["client", "server", "shared", "src"] as const;
const SKIP_DIRS = new Set([".git", "node_modules", "tests", "__tests__", "testing"]);
const ROOT_CODE_RE = /^[^.].*\.(?:[cm]?[jt]s|[jt]sx)$/;
const TEST_FILE_RE = /\.(?:test|spec|test-support)\.[^.]+$/;

interface PluginManifest {
  id?: unknown;
  name?: unknown;
  icon?: unknown;
  media?: unknown;
  [key: string]: unknown;
}

// Match the desktop loader's local v1 filenames. Never copy undeclared files
// or fall back to compiling a compatibility entry on a malformed declaration.
function stageWasm(dir: string, out: string, declaration: unknown): void {
  if (!declaration || typeof declaration !== "object") throw new Error("Invalid Wasm declaration");
  const { abi, ui, server } = declaration as Record<string, unknown>;
  if (abi !== 1 || (ui === undefined && server === undefined)) throw new Error("Invalid Wasm ABI or roles");
  for (const name of new Set([ui, server])) {
    if (name === undefined) continue;
    if (typeof name !== "string" || !/^[A-Za-z0-9_-]+\.wasm$/.test(name)) {
      throw new Error("Expected a local Wasm filename");
    }
    const file = join(dir, name);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 512 * 1024 || !WebAssembly.validate(readFileSync(file))) {
      throw new Error("Invalid Wasm module " + name);
    }
    copyFileSync(file, join(out, name));
  }
}

function normalizeBundledPluginId(rawId: string): string {
  return rawId.startsWith("paseo-") ? rawId.slice("paseo-".length) : rawId;
}

function stageManagerSqlite(outDir: string): void {
  const statsPath = join(outDir, "server", "statistics.ts");
  if (!existsSync(statsPath)) return;
  let source = readFileSync(statsPath, "utf8");
  const bunImport = 'import { Database } from "bun:sqlite";';
  if (!source.includes(bunImport)) return;
  source = source
    .replace(bunImport, 'import { DatabaseSync as Database } from "node:sqlite";')
    .replace(
      "new Database(dbPath, { readonly: true, create: false })",
      "new Database(dbPath, { readOnly: true })",
    )
    .replaceAll("db.query(", "db.prepare(");
  writeFileSync(statsPath, source);
}

function stageYoloPaths(outDir: string): void {
  const storePath = join(outDir, "server", "store.ts");
  if (!existsSync(storePath)) return;
  let source = readFileSync(storePath, "utf8");
  const target = '  return join(home, "plugin-data", "paseo-yolo", "state.json");';
  if (!source.includes(target)) return;
  if (!source.includes("existsSync")) {
    source = source.replace(
      'import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";',
      'import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";',
    );
  }
  source = source.replace(
    target,
    [
      '  const preferred = join(home, "plugin-data", "yolo", "state.json");',
      '  const legacy = join(home, "plugin-data", "paseo-yolo", "state.json");',
      '  return existsSync(preferred) || !existsSync(legacy) ? preferred : legacy;',
    ].join("\n"),
  );
  writeFileSync(storePath, source);
}

function isRelativeInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function copyCodeTree(srcDir: string, destDir: string): number {
  let copied = 0;
  const names = readdirSync(srcDir).sort();
  for (const name of names) {
    if (name.startsWith(".") || SKIP_DIRS.has(name)) continue;
    const srcPath = join(srcDir, name);
    const stat = lstatSync(srcPath);
    if (stat.isSymbolicLink()) continue;
    const destPath = join(destDir, name);
    if (stat.isDirectory()) {
      copied += copyCodeTree(srcPath, destPath);
    } else if (stat.isFile()) {
      if (TEST_FILE_RE.test(name)) continue;
      mkdirSync(dirname(destPath), { recursive: true });
      copyFileSync(srcPath, destPath);
      copied++;
    }
  }
  return copied;
}

export function stageBundledPlugins(srcRoot: string, destRoot: string): string[] {
  const resolvedSrc = resolve(srcRoot);
  const resolvedDest = resolve(destRoot);
  if (!existsSync(resolvedSrc)) {
    throw new Error(`Bundled plugins source directory does not exist: ${resolvedSrc}`);
  }
  rmSync(resolvedDest, { recursive: true, force: true });
  mkdirSync(resolvedDest, { recursive: true });

  const staged: string[] = [];
  const seen = new Set<string>();
  const entries = readdirSync(resolvedSrc).sort();

  for (const entry of entries) {
    if (entry.startsWith(".")) continue;
    const pluginDir = join(resolvedSrc, entry);
    const stat = lstatSync(pluginDir);
    if (!stat.isDirectory()) continue;

    const children = readdirSync(pluginDir);
    if (children.length === 0) {
      throw new Error(
        `Bundled plugin directory "${entry}" is empty; initialize submodules with: git submodule update --init`,
      );
    }

    const manifestPath = join(pluginDir, "paseo-plugin.json");
    if (!existsSync(manifestPath) || !lstatSync(manifestPath).isFile()) continue;

    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as PluginManifest;
    if (typeof manifest.id !== "string" || !PLUGIN_ID_RE.test(manifest.id)) {
      throw new Error(`Invalid plugin id in ${manifestPath}`);
    }
    const id = normalizeBundledPluginId(manifest.id);
    if (!PLUGIN_ID_RE.test(id)) {
      throw new Error(`Invalid normalized plugin id "${id}" in ${manifestPath}`);
    }
    if (seen.has(id)) {
      throw new Error(`Duplicate bundled plugin id "${id}" in ${pluginDir}`);
    }
    seen.add(id);

    const outDir = join(resolvedDest, id);
    mkdirSync(outDir, { recursive: true });

    const wasm = Object.hasOwn(manifest, "wasm");
    if (wasm) {
      if ("build" in manifest) throw new Error("Wasm plugins cannot run build commands");
      stageWasm(pluginDir, outDir, manifest.wasm);
    }
    for (const name of children.sort()) {
      if (wasm && ROOT_CODE_RE.test(name)) continue;
      if (!TOP_LEVEL_FILES.has(name) && !OVERVIEW_LOCALE_RE.test(name) &&
          !(ROOT_CODE_RE.test(name) && !TEST_FILE_RE.test(name))) continue;
      const srcPath = join(pluginDir, name);
      const fileStat = lstatSync(srcPath);
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) continue;
      copyFileSync(srcPath, join(outDir, name));
    }

    if (id !== manifest.id || (id === "subscriptions" && manifest.name === "Paseo Subscriptions")) {
      const updatedManifest: PluginManifest = { ...manifest, id };
      if (id === "subscriptions" && updatedManifest.name === "Paseo Subscriptions") {
        updatedManifest.name = "Subscriptions";
      }
      writeFileSync(join(outDir, "paseo-plugin.json"), `${JSON.stringify(updatedManifest, null, 2)}\n`);
    }

    for (const dirName of wasm ? [] : CODE_DIRS) {
      const codeDir = join(pluginDir, dirName);
      if (!existsSync(codeDir)) continue;
      const dirStat = lstatSync(codeDir);
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) continue;
      copyCodeTree(codeDir, join(outDir, dirName));
    }

    const media = Array.isArray(manifest.media) ? manifest.media : [];
    for (const asset of [manifest.icon, ...media]) {
      if (typeof asset !== "string" || !asset || /[:\\]/.test(asset) || isAbsolute(asset)) continue;
      if (asset !== manifest.icon && !/\.(png|jpe?g|webp|gif)$/i.test(asset)) continue;
      const parts = asset.split("/");
      if (parts.includes("..")) continue;
      const source = resolve(pluginDir, asset);
      if (!isRelativeInside(pluginDir, source) || !existsSync(source)) continue;
      // A symlink in a parent folder can also lead outside the plugin.
      if (parts.some((_, i) => lstatSync(join(pluginDir, ...parts.slice(0, i + 1))).isSymbolicLink())) continue;
      if (!lstatSync(source).isFile()) continue;
      const target = resolve(outDir, asset);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(source, target);
    }

    if (id === "manager") stageManagerSqlite(outDir);
    if (id === "subscriptions") stageSubscriptionImport(outDir);
    if (id === "yolo") stageYoloPaths(outDir);
    staged.push(id);
  }

  return staged;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [srcDir, destDir] = process.argv.slice(2);
  if (!srcDir || !destDir) {
    throw new Error("usage: stage-bundled-plugins.ts <src-dir> <dest-dir>");
  }
  const staged = stageBundledPlugins(srcDir, destDir);
  console.log(`staged ${staged.length} bundled plugins: ${staged.join(", ")}`);
}
