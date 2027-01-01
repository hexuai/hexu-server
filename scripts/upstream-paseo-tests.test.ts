import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  badgeColor,
  buildSummary,
  formatBadge,
  parseCliArgs,
  parseRunAllJson,
  parseRunAllLog,
} from "./upstream-paseo-tests.ts";

test("badgeColor matches pass-rate thresholds", () => {
  expect(badgeColor(38, 38)).toBe("brightgreen");
  expect(badgeColor(9, 10)).toBe("green");
  expect(badgeColor(35, 38)).toBe("green");
  expect(badgeColor(3, 4)).toBe("yellowgreen");
  expect(badgeColor(1, 2)).toBe("yellow");
  expect(badgeColor(49, 100)).toBe("orange");
  expect(badgeColor(0, 0)).toBe("orange");
});

test("formatBadge emits valid Shields.io endpoint JSON", () => {
  expect(formatBadge({ passed: 37, total: 38 })).toEqual({
    schemaVersion: 1,
    label: "upstream Paseo tests",
    message: "37/38 passing",
    color: "green",
  });
});

test("parseRunAllJson parses run-all.ts --json-output payload", () => {
  const raw = JSON.stringify({
    suite: "cli-local",
    command: "npm run test:local --workspace=@getpaseo/cli",
    counts: { passed: 36, failed: 2, skipped: 0 },
    skippedTests: [],
    failures: [
      { test: "15-provider", error: "Timed out waiting for provider" },
      { test: "44-usage", error: "Plugin install failed" },
    ],
  });
  const parsed = parseRunAllJson(raw);
  expect(parsed.counts).toEqual({ passed: 36, failed: 2, skipped: 0, total: 38 });
  expect(parsed.failures).toHaveLength(2);
  expect(parsed.failures[0]).toEqual({
    test: "15-provider",
    error: "Timed out waiting for provider",
  });
});

test("parseRunAllJson rejects invalid counts", () => {
  expect(() => parseRunAllJson(JSON.stringify({ counts: { passed: -1, failed: 0 } }))).toThrow(
    "Invalid passed count",
  );
  expect(() => parseRunAllJson(JSON.stringify({}))).toThrow("Missing counts object");
});

test("parseRunAllLog extracts counts and failures from runner output", () => {
  const log = [
    "✅ 01-foundation PASSED",
    "❌ 44-usage FAILED",
    "==================================================",
    "📊 Test Results",
    "==================================================",
    "  ✅ Passed: 37",
    "  ❌ Failed: 1",
    "  📝 Total:  38",
    "",
    "❌ Failed tests:",
    "  - 44-usage",
    "    External plugin install timed out",
    "",
  ].join("\n");

  const parsed = parseRunAllLog(log);
  expect(parsed.counts).toEqual({ passed: 37, failed: 1, skipped: 0, total: 38 });
  expect(parsed.failures).toEqual([
    { test: "44-usage", error: "External plugin install timed out" },
  ]);
});

test("parseCliArgs parses flags and rejects conflicting inputs", () => {
  const parsed = parseCliArgs(
    ["--cli", "/tmp/hexud", "--concurrency", "2", "--allow-failures"],
    {},
  );
  expect(parsed.cli).toBe("/tmp/hexud");
  expect(parsed.concurrency).toBe(2);
  expect(parsed.allowFailures).toBe(true);
  expect(parsed.paseoDir).toBe(join(import.meta.dir, "../../hexu-paseo"));

  const fromEnv = parseCliArgs([], { HEXU_PASEO_DIR: "/tmp/custom-hexu-paseo" });
  expect(fromEnv.paseoDir).toBe("/tmp/custom-hexu-paseo");

  const fromFlag = parseCliArgs(["--paseo-dir", "/tmp/flag-hexu-paseo"], {
    HEXU_PASEO_DIR: "/tmp/custom-hexu-paseo",
  });
  expect(fromFlag.paseoDir).toBe("/tmp/flag-hexu-paseo");

  expect(() => parseCliArgs(["--from-json", "a.json", "--from-log", "b.log"], {})).toThrow(
    "at most one",
  );
  expect(() => parseCliArgs(["--concurrency", "0"], {})).toThrow("positive integer");
  expect(() => parseCliArgs(["--bogus"], {})).toThrow("Unknown option");
});

test("CLI --from-json writes badge and summary JSON files", () => {
  const dir = mkdtempSync(join(tmpdir(), "upstream-paseo-tests-"));
  try {
    const inputPath = join(dir, "run-all.json");
    const badgePath = join(dir, "badge.json");
    const summaryPath = join(dir, "summary.json");
    writeFileSync(
      inputPath,
      JSON.stringify({
        suite: "cli-local",
        command: "npm run test:local --workspace=@getpaseo/cli",
        counts: { passed: 38, failed: 0, skipped: 0 },
        skippedTests: [],
        failures: [],
      }),
    );

    const proc = spawnSync(
      process.execPath,
      [
        join(import.meta.dir, "upstream-paseo-tests.ts"),
        "--from-json",
        inputPath,
        "--badge-out",
        badgePath,
        "--summary-out",
        summaryPath,
      ],
      { encoding: "utf8" },
    );
    expect(proc.status).toBe(0);

    const badge = JSON.parse(readFileSync(badgePath, "utf8"));
    expect(badge).toEqual({
      schemaVersion: 1,
      label: "upstream Paseo tests",
      message: "38/38 passing",
      color: "brightgreen",
    });

    const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
    expect(summary.counts).toEqual({ passed: 38, failed: 0, skipped: 0, total: 38 });
    expect(summary.badge).toEqual(badge);
    expect(typeof summary.recordedAt).toBe("string");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildSummary attaches badge and metadata", () => {
  const result = parseRunAllJson(
    JSON.stringify({
      suite: "cli-local",
      command: "npm run test:local --workspace=@getpaseo/cli",
      counts: { passed: 30, failed: 8, skipped: 0 },
      skippedTests: [],
      failures: [],
    }),
  );
  const summary = buildSummary(result, {
    paseoCommit: "7894c54ff",
    recordedAt: "2026-12-30T00:00:00.000Z",
  });
  expect(summary.badge.color).toBe("yellowgreen");
  expect(summary.paseoCommit).toBe("7894c54ff");
  expect(summary.recordedAt).toBe("2026-12-30T00:00:00.000Z");
});
