import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { stageBundledPlugins } from "./stage-bundled-plugins.ts";

const ROOT = resolve(import.meta.dir, "..");
const PLUGINS_ROOT = resolve(process.env.HEXU_PLUGINS_DIR || join(ROOT, "..", "hexu", "plugins"));
const UI_ROOT = resolve(process.env.HEXU_UI_DIR || join(ROOT, "..", "hexu-ui"));
const BUNDLED_SERVER_PLUGINS = ["cua-driver", "manager", "parquet", "sortie", "visual-ask"];
const hasBoard = existsSync(join(PLUGINS_ROOT, "shared-board", "paseo-plugin.json"));
if (hasBoard) BUNDLED_SERVER_PLUGINS.push("shared-board");

function hasPopulatedPlugins(dir: string): boolean {
  if (!existsSync(dir)) return false;
  return BUNDLED_SERVER_PLUGINS.every((name) => existsSync(join(dir, name, "index.server.ts")));
}

function hasInitializedSubmodules(dir: string): boolean {
  if (!hasPopulatedPlugins(dir)) return false;
  return ["alias", "cleanup", "daybreak", "subscriptions", "yolo"].every((name) => {
    const pluginDir = join(dir, name);
    return existsSync(pluginDir) && readdirSync(pluginDir).length > 0;
  });
}

const withPlugins = test.skipIf(!hasPopulatedPlugins(PLUGINS_ROOT));
const withAllSubmodules = test.skipIf(!hasInitializedSubmodules(PLUGINS_ROOT));
const withUi = test.skipIf(
  !existsSync(join(UI_ROOT, "manager-files.txt")) || !hasPopulatedPlugins(PLUGINS_ROOT),
);

describe("bundled plugins standalone build and regressions", () => {
  for (const name of BUNDLED_SERVER_PLUGINS) {
    withPlugins(`${name} bundles cleanly in an isolated directory with no node_modules`, () => {
      const src = join(PLUGINS_ROOT, name);
      const entry = join(src, "index.server.ts");
      expect(existsSync(entry)).toBe(true);

      const isolated = mkdtempSync(join(tmpdir(), `hexu-plugin-check-${name}-`));
      try {
        cpSync(src, isolated, {
          recursive: true,
          filter: (p) => {
            const rel = p.slice(src.length);
            return (
              !rel.includes("/node_modules") &&
              !rel.includes("/.git") &&
              !rel.endsWith(".test.ts") &&
              !rel.endsWith(".test.tsx")
            );
          },
        });
        const outdir = join(isolated, "out");
        const res = Bun.spawnSync(
          [
            "bun",
            "build",
            join(isolated, "index.server.ts"),
            "--target=bun",
            "--external=@getpaseo/plugin",
            "--external=@getpaseo/plugin/server",
            "--external=zod",
            `--outdir=${outdir}`,
          ],
          { cwd: isolated, stderr: "pipe", stdout: "pipe" },
        );
        const detail = `${res.stdout.toString()}\n${res.stderr.toString()}`.trim();
        expect(res.exitCode, detail).toBe(0);
      } finally {
        rmSync(isolated, { recursive: true, force: true });
      }
    });
  }

  withUi("hexu-ui/manager-files.txt lists valid files with zero @getpaseo/client imports", () => {
    const listPath = join(UI_ROOT, "manager-files.txt");
    const files = readFileSync(listPath, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    expect(files.length).toBeGreaterThan(0);
    for (const rel of files) {
      const full = join(PLUGINS_ROOT, "manager", rel);
      expect(existsSync(full), `missing ${rel}`).toBe(true);
      const text = readFileSync(full, "utf8");
      expect(text, `${rel} must not import @getpaseo/client`).not.toContain("@getpaseo/client");
    }
  });

  withPlugins("cua-driver START_DRIVER_SCRIPT clears stale socket, fixes ownership, and disables telemetry", () => {
    const text = readFileSync(
      join(PLUGINS_ROOT, "cua-driver", "server", "container.ts"),
      "utf8",
    );
    expect(text).toContain("rm -f /home/cua/.cache/cua-driver/cua-driver.sock");
    expect(text).toContain("chown -R cua:cua /home/cua/.cua-driver /home/cua/.cache/cua-driver");
    expect(text).toContain("cua-driver telemetry disable");
    expect(text).toContain("command -v ffmpeg");
  });

  withPlugins("manager resolves provider/model via listModels when model is omitted", () => {
    const text = readFileSync(
      join(PLUGINS_ROOT, "manager", "server", "actions.ts"),
      "utf8",
    );
    expect(text).toContain("paseo.providers?.listModels");
    expect(text).toContain("${provider}/${model}");
  });

  test("stageBundledPlugins includes only declared local images", () => {
    const root = mkdtempSync(join(tmpdir(), "hexu-stage-media-"));
    try {
      const plugin = join(root, "src", "gallery");
      mkdirSync(join(plugin, "assets"), { recursive: true });
      writeFileSync(join(plugin, "paseo-plugin.json"), JSON.stringify({
        id: "gallery",
        icon: "assets/icon.png",
        media: ["assets/screen.png", "https://example.org/remote.png", "../outside.png", "link/outside.png", "assets/extra.txt"],
      }));
      for (const name of ["icon.png", "screen.png", "extra.png", "extra.txt"]) {
        writeFileSync(join(plugin, "assets", name), name);
      }
      writeFileSync(join(root, "src", "outside.png"), "outside");
      symlinkSync(join(root, "src"), join(plugin, "link"), "junction");
      const dest = join(root, "dest");
      stageBundledPlugins(join(root, "src"), dest);
      const assets = join(dest, "gallery", "assets");
      expect(readdirSync(assets).sort()).toEqual(["icon.png", "screen.png"]);
      expect(readFileSync(join(assets, "screen.png"), "utf8")).toBe("screen.png");
      expect(existsSync(join(dest, "outside.png"))).toBe(false);
      expect(existsSync(join(dest, "gallery", "link"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("stageBundledPlugins rewrites bun:sqlite in manager/server/statistics.ts to node:sqlite", () => {
    const root = mkdtempSync(join(tmpdir(), "hexu-stage-manager-"));
    try {
      const mgr = join(root, "src", "manager");
      mkdirSync(join(mgr, "server"), { recursive: true });
      writeFileSync(join(mgr, "paseo-plugin.json"), JSON.stringify({ id: "manager", name: "Manager" }));
      writeFileSync(join(mgr, "index.server.ts"), 'export { run } from "./server/statistics";\n');
      writeFileSync(
        join(mgr, "server", "statistics.ts"),
        [
          'import { Database } from "bun:sqlite";',
          "export function run(dbPath: string) {",
          "  const db = new Database(dbPath, { readonly: true, create: false });",
          '  return db.query("SELECT 1").all();',
          "}",
        ].join("\n"),
      );
      const dest = join(root, "dest");
      expect(stageBundledPlugins(join(root, "src"), dest)).toEqual(["manager"]);
      const staged = readFileSync(join(dest, "manager", "server", "statistics.ts"), "utf8");
      expect(staged).toContain('import { DatabaseSync as Database } from "node:sqlite";');
      expect(staged).toContain("new Database(dbPath, { readOnly: true })");
      expect(staged).toContain('db.prepare("SELECT 1").all()');
      expect(staged).not.toContain("bun:sqlite");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  withAllSubmodules("stageBundledPlugins stages all plugins with unprefixed IDs including parquet", () => {
    const dest = mkdtempSync(join(tmpdir(), "hexu-stage-all-"));
    try {
      const staged = stageBundledPlugins(PLUGINS_ROOT, dest);
      // The release pin and a newer checkout can contain different plugin sets.
      const manifests = readdirSync(PLUGINS_ROOT).filter((id) =>
        existsSync(join(PLUGINS_ROOT, id, "paseo-plugin.json")),
      );
      expect(staged).toEqual(manifests.sort());
      expect(staged).toEqual(expect.arrayContaining([
        "alias",
        "cleanup",
        "cua-driver",
        "daybreak",
        "manager",
        "parquet",
        ...(hasBoard ? ["shared-board"] : []),
        "sortie",
        "subscriptions",
        "visual-ask",
        "yolo",
      ]));
      if (hasBoard) expect(existsSync(join(dest, "shared-board", "transport"))).toBe(false);
      for (const id of staged) {
        const manifest = JSON.parse(readFileSync(join(dest, id, "paseo-plugin.json"), "utf8"));
        expect(manifest.id).toBe(id);
        expect(id.startsWith("paseo-")).toBe(false);
      }
      const subsManifest = JSON.parse(readFileSync(join(dest, "subscriptions", "paseo-plugin.json"), "utf8"));
      expect(subsManifest.name).toBe("Subscriptions");
    } finally {
      rmSync(dest, { recursive: true, force: true });
    }
  });
});
