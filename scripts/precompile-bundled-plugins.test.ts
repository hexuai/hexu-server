import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { precompileBundledPlugins, sourceHash } from "./precompile-bundled-plugins.ts";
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

const linux = test.skipIf(process.platform !== "linux" || process.arch !== "x64");
linux("builds each staged client once with hexu-ui entry precedence and writes its checksum", () => {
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
  precompileBundledPlugins(release, (entry, library) => writeFileSync(library, readFileSync(entry)));
  expect(readdirSync(out)).toHaveLength(8);
  for (const id of ["tsx", "ts", "jsx", "js"]) {
    const hash = sourceHash(join(release, "plugins", id));
    const lib = join(out, `${id}.v1-linux-x86_64-${hash}.so`);
    expect(readFileSync(lib, "utf8")).toBe(id);
    expect(readFileSync(lib + ".sha256", "utf8").trim()).toBe(createHash("sha256").update(id).digest("hex"));
  }
});

linux("a failed build stops packaging before publishing a checksum", () => {
  const release = fixture();
  mkdirSync(join(release, "plugins/demo"), { recursive: true });
  writeFileSync(join(release, "plugins/demo/index.client.tsx"), "");
  expect(() => precompileBundledPlugins(release, () => { throw new Error("compiler failed"); })).toThrow("compiler failed");
  expect(readdirSync(join(release, "aot-plugins"))).toEqual([]);
});
