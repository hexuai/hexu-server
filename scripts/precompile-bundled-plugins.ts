// Run after staging so the hash covers exactly the files hexu installs.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const builder = fileURLToPath(new URL("./build-porffor-plugin-so.mjs", import.meta.url));
const entries = ["index.hexu.tsx", "index.hexu.ts", "index.client.tsx", "index.client.ts", "index.client.jsx", "index.client.js"];

function sha256(path: string) {
  return createHash("sha256").update(readFileSync(path)).digest();
}

// Match manager::plugin_digest. Each UTF-8 path ends in NUL and precedes a fixed-size digest.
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

function compile(entry: string, output: string) {
  execFileSync("node", [builder, entry, output, "--portable"], {
    stdio: "inherit",
    env: { ...process.env, PORFFOR_BUNDLE_ONLY: "0" },
  });
}

export function precompileBundledPlugins(release: string, build = compile) {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("The portable hexu-ui plugin builder requires Linux x64");
  }
  const plugins = join(release, "plugins");
  const out = join(release, "aot-plugins");
  mkdirSync(out, { recursive: true });
  for (const id of readdirSync(plugins).sort()) {
    const dir = join(plugins, id);
    const entry = entries.map(name => join(dir, name)).find(path => existsSync(path));
    if (!entry) continue;
    const key = `${id}.v1-linux-x86_64-${sourceHash(dir)}.so`;
    const library = join(out, key);
    build(entry, library);
    writeFileSync(library + ".sha256", sha256(library).toString("hex") + "\n");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error("usage: precompile-bundled-plugins.ts <staged-release>");
  precompileBundledPlugins(resolve(process.argv[2]));
}
