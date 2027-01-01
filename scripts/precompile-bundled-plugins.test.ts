import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bundleServerEntry,
  buildSharedBoardHelper,
  clientLibraryName,
  findClientEntry,
  nativeServerExecutableName,
  precompileBundledPlugins,
  precompileBundledServerPlugins,
  resolvePluginTarget,
  sourceHash,
} from "./precompile-bundled-plugins.ts";
import { stageBundledPlugins } from "./stage-bundled-plugins.ts";

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "hexu-aot-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("source digest matches hexu-ui and covers nested edits and manifest versions", () => {
  const dir = fixture();
  mkdirSync(join(dir, "shared"));
  const helper = join(dir, "shared/util.ts");
  writeFileSync(helper, "helper");
  writeFileSync(join(dir, "index.client.ts"), "client");
  const hash = sourceHash(dir);
  writeFileSync(join(dir, ".hexu-bundled"), "installer marker");
  expect(sourceHash(dir)).toBe(hash);
  expect(hash).toBe("1009675ab3108ce8cb260baa7eb06ee242caf2ed7e9e9d70abccbef9f83d342d");
  writeFileSync(helper, "modified");
  expect(sourceHash(dir)).not.toBe(hash);
  const manifest = join(dir, "paseo-plugin.json");
  writeFileSync(manifest, '{"version":"1"}');
  const first = sourceHash(dir);
  writeFileSync(manifest, '{"version":"2"}');
  expect(sourceHash(dir)).not.toBe(first);
});

test("resolves all supported desktop targets and library extensions", () => {
  expect(resolvePluginTarget("linux", "x64")).toEqual({
    os: "linux",
    arch: "x86_64",
    ext: "so",
    exe: "",
    platform: "linux",
  });
  expect(resolvePluginTarget("linux", "arm64")).toEqual({
    os: "linux",
    arch: "aarch64",
    ext: "so",
    exe: "",
    platform: "linux",
  });
  expect(resolvePluginTarget("win32", "x64")).toEqual({
    os: "windows",
    arch: "x86_64",
    ext: "dll",
    exe: ".exe",
    platform: "win32",
  });
  expect(resolvePluginTarget("darwin", "arm64")).toEqual({
    os: "macos",
    arch: "aarch64",
    ext: "dylib",
    exe: "",
    platform: "darwin",
  });
  expect(resolvePluginTarget("darwin", "x64")).toEqual({
    os: "macos",
    arch: "x86_64",
    ext: "dylib",
    exe: "",
    platform: "darwin",
  });
  expect(() => resolvePluginTarget("freebsd", "x64")).toThrow(/Unsupported platform\/arch/);
});

test("matches hexu-ui find_client_entry precedence including DSH and headless RPC actions", () => {
  const dir = fixture();
  mkdirSync(join(dir, "lib"));
  writeFileSync(join(dir, "lib/client.js"), "");
  expect(findClientEntry(dir)).toBeNull();

  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ dsh: { client: {} }, exports: { "./client": { default: "./lib/client.js" } } }),
  );
  expect(findClientEntry(dir)).toBe(join(dir, "lib/client.js"));

  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ dsh: { client: {} }, exports: { "./client": "../escape.js" } }),
  );
  expect(findClientEntry(dir)).toBeNull();

  writeFileSync(join(dir, "paseo-plugin.json"), JSON.stringify({ managerActions: { run: { rpc: true } } }));
  expect(findClientEntry(dir)).toBeNull();
  writeFileSync(join(dir, "index.server.ts"), "");
  expect(findClientEntry(dir)).toBe(join(dir, "paseo-plugin.json"));

  writeFileSync(join(dir, "index.client.tsx"), "");
  expect(findClientEntry(dir)).toBe(join(dir, "index.client.tsx"));
  writeFileSync(join(dir, "index.hexu.tsx"), "");
  expect(findClientEntry(dir)).toBe(join(dir, "index.hexu.tsx"));
});

test("builds each staged client once with hexu-ui naming and checksums across Linux, Windows, and macOS", async () => {
  const targets = [
    resolvePluginTarget("linux", "x64"),
    resolvePluginTarget("win32", "x64"),
    resolvePluginTarget("darwin", "arm64"),
    resolvePluginTarget("darwin", "x64"),
  ];
  for (const target of targets) {
    const release = fixture();
    for (const id of ["tsx", "ts", "jsx", "js", "server"]) {
      const dir = join(release, "src", id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "paseo-plugin.json"), JSON.stringify({ id }));
      writeFileSync(join(dir, "index.server.ts"), "");
      if (id !== "server") writeFileSync(join(dir, "index.client." + id), id);
      if (id === "tsx") writeFileSync(join(dir, "index.client.ts"), "lower priority");
    }
    stageBundledPlugins(join(release, "src"), join(release, "plugins"));
    const out = join(release, "aot-plugins");
    const built = await precompileBundledPlugins(
      release,
      (entry, library) => writeFileSync(library, readFileSync(entry)),
      target,
    );
    expect(built).toEqual(["js", "jsx", "ts", "tsx"]);
    expect(readdirSync(out)).toHaveLength(8);
    for (const id of ["tsx", "ts", "jsx", "js"]) {
      const hash = sourceHash(join(release, "plugins", id));
      const lib = join(out, clientLibraryName(id, hash, target));
      expect(readFileSync(lib, "utf8")).toBe(id);
      expect(readFileSync(lib + ".sha256", "utf8").trim()).toBe(
        createHash("sha256").update(id).digest("hex"),
      );
    }
  }
});

test("a failed client build stops packaging before publishing a checksum", async () => {
  const release = fixture();
  mkdirSync(join(release, "plugins/demo"), { recursive: true });
  writeFileSync(join(release, "plugins/demo/index.client.tsx"), "");
  await expect(
    precompileBundledPlugins(
      release,
      () => {
        throw new Error("compiler failed");
      },
      resolvePluginTarget("linux", "x64"),
    ),
  ).rejects.toThrow("compiler failed");
  expect(readdirSync(join(release, "aot-plugins"))).toEqual([]);
});

test("restores matching client artifacts and rebuilds when source, target, or compiler inputs change", async () => {
  const cache = { root: fixture(), fingerprint: "compiler-1" };
  const target = resolvePluginTarget("linux", "x64");
  let compiles = 0;
  async function packageClient(source: string, platform = target, cacheInput = cache) {
    const release = fixture();
    const plugin = join(release, "plugins", "demo");
    mkdirSync(plugin, { recursive: true });
    writeFileSync(join(plugin, "index.client.ts"), source);
    await precompileBundledPlugins(release, (entry, output) => {
      compiles += 1;
      writeFileSync(output, readFileSync(entry));
    }, platform, { cache: cacheInput });
    const library = join(release, "aot-plugins", clientLibraryName("demo", sourceHash(plugin), platform));
    expect(readFileSync(library, "utf8")).toBe(source);
    expect(readFileSync(library + ".sha256", "utf8").trim()).toBe(
      createHash("sha256").update(source).digest("hex"),
    );
  }
  await packageClient("one");
  await packageClient("one");
  const nextCache = { root: fixture(), fingerprint: cache.fingerprint, previousRoot: cache.root };
  await packageClient("one", target, nextCache);
  expect(readdirSync(nextCache.root)).toEqual(readdirSync(cache.root));
  expect(compiles).toBe(1);
  writeFileSync(join(cache.root, readdirSync(cache.root)[0]!), "corrupt");
  await packageClient("one");
  await packageClient("two");
  await packageClient("one", resolvePluginTarget("win32", "x64"));
  await packageClient("one", target, { ...cache, fingerprint: "compiler-2" });
  expect(compiles).toBe(5);
});

test("server workers use separate workspaces and reuse identical bundles in a fresh package", async () => {
  const cache = { root: fixture(), fingerprint: "runtime-1" };
  const target = resolvePluginTarget("linux", "x64");
  const workspaces = new Set<string>();
  let starts = 0;
  let releaseWorkers!: () => void;
  const bothWorkersStarted = new Promise<void>((resolve) => { releaseWorkers = resolve; });
  async function packageServer() {
    const release = fixture();
    mkdirSync(join(release, "plugin-runtime"));
    writeFileSync(join(release, "plugin-runtime", "revision"), "runtime-1");
    for (const id of ["alpha", "alpha-copy", "beta"]) {
      const dir = join(release, "plugins", id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "index.server.ts"), id === "beta" ? "beta" : "alpha");
    }
    expect(await precompileBundledServerPlugins(release, {
      target, jobs: 2, cache,
      bundleServer: async (entry) => readFileSync(entry, "utf8"),
      compileServer: async (bundle, _runtime, work, output) => {
        workspaces.add(work);
        starts += 1;
        if (starts === 2) releaseWorkers();
        await bothWorkersStarted;
        writeFileSync(output, bundle);
      },
    })).toEqual(["alpha", "alpha-copy", "beta"]);
    const out = join(release, "plugin-runtime", "prebuilt");
    expect(readdirSync(out)).toHaveLength(2);
    for (const bundle of ["alpha", "beta"]) {
      expect(readFileSync(join(out, nativeServerExecutableName("runtime-1", bundle)), "utf8")).toBe(bundle);
    }
  }
  await packageServer();
  expect(workspaces.size).toBe(2);
  await packageServer();
  expect(starts).toBe(2);
});

test("skips absent Shared Board and rejects a missing helper module when staged", () => {
  const release = fixture();
  const plugins = join(release, "plugins");
  buildSharedBoardHelper(release, plugins);
  expect(existsSync(join(release, "plugin-runtime"))).toBe(false);
  mkdirSync(join(plugins, "shared-board"), { recursive: true });
  writeFileSync(join(plugins, "shared-board", "paseo-plugin.json"), "{}");
  expect(() => buildSharedBoardHelper(release, plugins)).toThrow();
});

test("precompiles staged server plugins into plugin-runtime/prebuilt with hexu-paseo cache keys", async () => {
  for (const [platform, arch] of [
    ["linux", "x64"],
    ["win32", "x64"],
    ["darwin", "arm64"],
  ] as const) {
    const release = fixture();
    const target = resolvePluginTarget(platform, arch);
    mkdirSync(join(release, "plugin-runtime"), { recursive: true });
    writeFileSync(join(release, "plugin-runtime", "revision"), "rev-abc123");

    for (const id of ["alpha", "beta", "client-only"]) {
      const dir = join(release, "plugins", id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "paseo-plugin.json"), JSON.stringify({ id }));
      if (id !== "client-only") {
        writeFileSync(join(dir, "index.server.ts"), `export default "${id}";`);
      }
    }

    const built = await precompileBundledServerPlugins(release, {
      target,
      bundleServer: async (entry) => `// bundled:${readFileSync(entry, "utf8")}`,
      compileServer: (bundle, _runtime, _work, output) => {
        writeFileSync(output, `BIN:${bundle}`);
      },
    });

    expect(built).toEqual(["alpha", "beta"]);
    for (const id of ["alpha", "beta"]) {
      const expectedBundle = `// bundled:export default "${id}";`;
      const name = nativeServerExecutableName("rev-abc123", expectedBundle, platform);
      const outPath = join(release, "plugin-runtime", "prebuilt", name);
      expect(existsSync(outPath)).toBe(true);
      expect(readFileSync(outPath, "utf8")).toBe(`BIN:${expectedBundle}`);
      if (platform === "win32") expect(name.endsWith(".plugin.exe")).toBe(true);
      else expect(name.endsWith(".plugin")).toBe(true);
    }
  }
});

test("bundles server plugins with the daemon's esbuild, not the one at the repository root", async () => {
  const root = fixture();
  for (const dir of [".", "packages/server"]) {
    const esbuild = join(root, dir, "node_modules/esbuild");
    mkdirSync(esbuild, { recursive: true });
    writeFileSync(join(root, dir, "package.json"), "{}");
    writeFileSync(join(esbuild, "package.json"), JSON.stringify({ name: "esbuild", main: "index.js" }));
    writeFileSync(
      join(esbuild, "index.js"),
      `exports.build = async () => ({ outputFiles: [{ text: ${JSON.stringify(dir)} }] });`,
    );
  }
  const entry = join(root, "index.server.ts");
  writeFileSync(entry, "");
  const previous = process.env.HEXU_PASEO_DIR;
  process.env.HEXU_PASEO_DIR = root;
  try {
    expect(await bundleServerEntry(entry, join(root, "plugin-runtime"))).toBe("packages/server");
  } finally {
    if (previous === undefined) delete process.env.HEXU_PASEO_DIR;
    else process.env.HEXU_PASEO_DIR = previous;
  }
});

// Linux has a second file system to stand in for the other drive of a Windows runner.
const otherDrive = "/dev/shm";
const withOtherDrive = test.skipIf(
  !existsSync(otherDrive) || statSync(otherDrive).dev === statSync(tmpdir()).dev,
);
withOtherDrive("stores a compiled server plugin when the temporary folder is on another drive", async () => {
  const release = fixture();
  const runtime = join(release, "plugin-runtime");
  mkdirSync(join(runtime, "porffor-deps"), { recursive: true });
  mkdirSync(join(runtime, "sdk/node_modules"), { recursive: true });
  writeFileSync(join(runtime, "revision"), "rev");
  mkdirSync(join(release, "plugins/demo"), { recursive: true });
  writeFileSync(join(release, "plugins/demo/index.server.ts"), "");
  const compiler = join(release, "compiler.mjs");
  writeFileSync(
    compiler,
    `import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv.at(-1), "compiled");\n`,
  );
  const previous = { PORF_ENTRY: process.env.PORF_ENTRY, TMPDIR: process.env.TMPDIR };
  Object.assign(process.env, { PORF_ENTRY: compiler, TMPDIR: otherDrive });
  try {
    await precompileBundledServerPlugins(release, { bundleServer: async () => "bundle" });
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  const output = join(runtime, "prebuilt", nativeServerExecutableName("rev", "bundle"));
  expect(readFileSync(output, "utf8")).toBe("compiled");
});

test("Wasm roles stage once and bypass both native compilers", async () => {
  const root = fixture();
  const dir = join(root, "src", "alias");
  const dest = join(root, "plugins");
  mkdirSync(dir, { recursive: true });
  const manifest = (ui: string) => writeFileSync(join(dir, "paseo-plugin.json"), JSON.stringify({
    id: "paseo-alias", wasm: { abi: 1, ui, server: "alias.wasm" },
  }));
  for (const name of ["index.client.tsx", "index.server.ts", "support.ts"]) writeFileSync(join(dir, name), "throw Error()");
  const bytes = Buffer.from("0061736d01000000", "hex");
  writeFileSync(join(dir, "alias.wasm"), bytes);
  writeFileSync(join(dir, "other.wasm"), bytes);
  manifest("../alias.wasm");
  expect(() => stageBundledPlugins(join(root, "src"), dest)).toThrow("local Wasm");
  manifest("alias.wasm");
  expect(stageBundledPlugins(join(root, "src"), dest)).toEqual(["alias"]);
  expect(readdirSync(join(dest, "alias")).sort()).toEqual(["alias.wasm", "paseo-plugin.json"]);
  expect(readFileSync(join(dest, "alias", "alias.wasm"))).toEqual(bytes);
  for (const name of ["index.client.tsx", "index.server.ts"]) writeFileSync(join(dest, "alias", name), "throw Error()");
  mkdirSync(join(root, "plugin-runtime"));
  writeFileSync(join(root, "plugin-runtime", "revision"), "v1");
  const fail = (): never => { throw new Error("unexpected compiler call"); };
  expect(await precompileBundledPlugins(root, fail)).toEqual([]);
  expect(await precompileBundledServerPlugins(root, { bundleServer: fail, compileServer: fail })).toEqual([]);
});

test("plans only missing server bundles and requires verified shard outputs when assembling", async () => {
  const release = fixture();
  const cache = { root: fixture(), fingerprint: "fixture" };
  const target = resolvePluginTarget();
  const runtime = join(release, "plugin-runtime");
  const prebuilt = join(runtime, "prebuilt");
  mkdirSync(runtime);
  writeFileSync(join(runtime, "revision"), "rev");
  for (const id of ["alpha", "alpha-copy", "beta"]) {
    const dir = join(release, "plugins", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.server.ts"), id === "alpha-copy" ? "alpha" : id);
  }

  const compiled: string[] = [];
  const options = {
    cache,
    target,
    bundleServer: async (entry: string) => readFileSync(entry, "utf8"),
    compileServer: (bundle: string, _runtime: string, _work: string, path: string) => {
      compiled.push(bundle);
      writeFileSync(path, `binary:${bundle}`);
    },
  };

  await precompileBundledServerPlugins(release, {
    ...options, selection: { id: "alpha", client: false, server: true },
  });
  rmSync(prebuilt, { recursive: true });
  const dirty = new Map();
  await precompileBundledServerPlugins(release, { ...options, dirty });
  expect([...dirty.values()]).toEqual([{ id: "beta", client: false, server: true }]);
  expect(compiled).toEqual(["alpha"]);
  await expect(precompileBundledServerPlugins(release, { ...options, requireCacheHit: true }))
    .rejects.toThrow("Missing or invalid shard cache entry for server plugin beta");

  await precompileBundledServerPlugins(release, {
    ...options, selection: { id: "beta", client: false, server: true },
  });
  rmSync(prebuilt, { recursive: true });
  dirty.clear();
  await precompileBundledServerPlugins(release, { ...options, dirty });
  expect(dirty.size).toBe(0);
  await precompileBundledServerPlugins(release, { ...options, requireCacheHit: true });
  expect(compiled).toEqual(["alpha", "beta"]);
  for (const id of ["alpha", "beta"]) {
    expect(readFileSync(join(prebuilt, nativeServerExecutableName("rev", id)), "utf8")).toBe(`binary:${id}`);
  }
});
