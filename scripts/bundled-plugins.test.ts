import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { stageBundledPlugins } from "./stage-bundled-plugins.ts";

const ROOT = resolve(import.meta.dir, "..");
const BUNDLED_SERVER_PLUGINS = ["cua-driver", "manager", "parquet", "sortie", "visual-ask"];

describe("bundled plugins standalone build and regressions", () => {
  for (const name of BUNDLED_SERVER_PLUGINS) {
    test(`${name} bundles cleanly in an isolated directory with no node_modules`, () => {
      const src = join(ROOT, "plugins", name);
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

  test("native/hexu-ui/manager-files.txt lists valid files with zero @getpaseo/client imports", () => {
    const listPath = join(ROOT, "native", "hexu-ui", "manager-files.txt");
    const files = readFileSync(listPath, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    expect(files.length).toBeGreaterThan(0);
    for (const rel of files) {
      const full = join(ROOT, "plugins", "manager", rel);
      expect(existsSync(full), `missing ${rel}`).toBe(true);
      const text = readFileSync(full, "utf8");
      expect(text, `${rel} must not import @getpaseo/client`).not.toContain("@getpaseo/client");
    }
  });

  test("cua-driver START_DRIVER_SCRIPT clears stale socket, fixes ownership, and disables telemetry", () => {
    const text = readFileSync(
      join(ROOT, "plugins", "cua-driver", "server", "container.ts"),
      "utf8",
    );
    expect(text).toContain("rm -f /home/cua/.cache/cua-driver/cua-driver.sock");
    expect(text).toContain("chown -R cua:cua /home/cua/.cua-driver /home/cua/.cache/cua-driver");
    expect(text).toContain("cua-driver telemetry disable");
    expect(text).toContain("command -v ffmpeg");
  });

  test("manager resolves provider/model via listModels when model is omitted", () => {
    const text = readFileSync(
      join(ROOT, "plugins", "manager", "server", "actions.ts"),
      "utf8",
    );
    expect(text).toContain("paseo.providers?.listModels");
    expect(text).toContain("${provider}/${model}");
  });

  test("stageBundledPlugins stages all plugins with unprefixed IDs including parquet", () => {
    const dest = mkdtempSync(join(tmpdir(), "hexu-stage-all-"));
    try {
      const staged = stageBundledPlugins(join(ROOT, "plugins"), dest);
      expect(staged).toEqual([
        "alias",
        "cleanup",
        "cua-driver",
        "daybreak",
        "manager",
        "parquet",
        "sortie",
        "subscriptions",
        "visual-ask",
        "yolo",
      ]);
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
