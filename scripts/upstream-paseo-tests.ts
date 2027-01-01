#!/usr/bin/env bun
// Runs the upstream Paseo local CLI test suite against a native Porffor binary (or parses a
// captured run) and writes a Shields.io endpoint badge JSON file.
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

const ROOT = join(import.meta.dir, "..");
const DEFAULT_PASEO_DIR = resolve(ROOT, "../hexu-paseo");
const DEFAULT_BADGE_OUT = join(ROOT, "docs/badges/upstream-paseo-tests.json");
const BADGE_LABEL = "upstream Paseo tests";

export type BadgeColor = "brightgreen" | "green" | "yellowgreen" | "yellow" | "orange";

export interface ShieldsBadge {
  schemaVersion: 1;
  label: string;
  message: string;
  color: BadgeColor;
}

export interface TestFailure {
  test: string;
  error: string;
}

export interface SuiteCounts {
  passed: number;
  failed: number;
  skipped: number;
  total: number;
}

export interface SuiteResult {
  suite: string;
  command: string;
  counts: SuiteCounts;
  skippedTests: string[];
  failures: TestFailure[];
}

export interface SummaryReport extends SuiteResult {
  badge: ShieldsBadge;
  paseoCommit?: string;
  hexuCommit?: string;
  cliPath?: string;
  recordedAt: string;
}

export interface CliOptions {
  cli?: string;
  paseoDir: string;
  badgeOut: string;
  summaryOut?: string;
  fromJson?: string;
  fromLog?: string;
  concurrency?: number;
  allowFailures: boolean;
  help: boolean;
}

export function badgeColor(passed: number, total: number): BadgeColor {
  if (total <= 0 || passed < 0) return "orange";
  if (passed >= total) return "brightgreen";
  const rate = passed / total;
  if (rate >= 0.9) return "green";
  if (rate >= 0.75) return "yellowgreen";
  if (rate >= 0.5) return "yellow";
  return "orange";
}

export function formatBadge(counts: Pick<SuiteCounts, "passed" | "total">): ShieldsBadge {
  return {
    schemaVersion: 1,
    label: BADGE_LABEL,
    message: `${counts.passed}/${counts.total} passing`,
    color: badgeColor(counts.passed, counts.total),
  };
}

function asNonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid ${field} count: ${String(value)}`);
  }
  return value;
}

export function parseRunAllJson(raw: string): SuiteResult {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const countsObj = parsed.counts as Record<string, unknown> | undefined;
  if (!countsObj || typeof countsObj !== "object") {
    throw new Error("Missing counts object in run-all JSON output");
  }
  const passed = asNonNegativeInt(countsObj.passed, "passed");
  const failed = asNonNegativeInt(countsObj.failed, "failed");
  const skipped = countsObj.skipped === undefined ? 0 : asNonNegativeInt(countsObj.skipped, "skipped");
  const total = passed + failed + skipped;

  const skippedTests = Array.isArray(parsed.skippedTests)
    ? parsed.skippedTests.filter((item): item is string => typeof item === "string")
    : [];

  const failures: TestFailure[] = Array.isArray(parsed.failures)
    ? parsed.failures
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
        .map((item) => ({
          test: typeof item.test === "string" ? item.test : "unknown",
          error: typeof item.error === "string" ? item.error : "",
        }))
    : [];

  return {
    suite: typeof parsed.suite === "string" ? parsed.suite : "cli-local",
    command: typeof parsed.command === "string" ? parsed.command : "npm run test:local --workspace=@getpaseo/cli",
    counts: { passed, failed, skipped, total },
    skippedTests,
    failures,
  };
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

export function parseRunAllLog(rawLog: string): SuiteResult {
  const text = stripAnsi(rawLog);
  const lines = text.split(/\r?\n/);

  let passed: number | undefined;
  let failed: number | undefined;
  let totalFromSummary: number | undefined;

  for (const line of lines) {
    const passedMatch = line.match(/^\s*(?:✅\s*)?Passed:\s*(\d+)\s*$/);
    if (passedMatch) passed = Number.parseInt(passedMatch[1], 10);
    const failedMatch = line.match(/^\s*(?:❌\s*)?Failed:\s*(\d+)\s*$/);
    if (failedMatch) failed = Number.parseInt(failedMatch[1], 10);
    const totalMatch = line.match(/^\s*(?:📝\s*)?Total:\s*(\d+)\s*$/);
    if (totalMatch) totalFromSummary = Number.parseInt(totalMatch[1], 10);
  }

  const perTestPassed = new Set<string>();
  const perTestFailed = new Set<string>();
  for (const line of lines) {
    const okMatch = line.match(/^✅\s+(\S+)\s+PASSED\s*$/);
    if (okMatch) perTestPassed.add(okMatch[1]);
    const failMatch = line.match(/^❌\s+(\S+)\s+FAILED\s*$/);
    if (failMatch) perTestFailed.add(failMatch[1]);
  }

  if (passed === undefined || failed === undefined) {
    if (perTestPassed.size === 0 && perTestFailed.size === 0) {
      throw new Error("Could not find test summary or per-test results in log");
    }
    passed = perTestPassed.size;
    failed = perTestFailed.size;
  }

  const skipped =
    totalFromSummary !== undefined && totalFromSummary > passed + failed
      ? totalFromSummary - passed - failed
      : 0;
  const total = passed + failed + skipped;

  const failures: TestFailure[] = [];
  const failedSectionIdx = lines.findIndex((line) => /^\s*(?:❌\s*)?Failed tests:\s*$/.test(line));
  if (failedSectionIdx !== -1) {
    for (let i = failedSectionIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) break;
      const itemMatch = line.match(/^\s*-\s+(\S+)\s*$/);
      if (itemMatch) {
        const nextLine = lines[i + 1] ?? "";
        const errorLine = /^\s{4,}\S/.test(nextLine) ? nextLine.trim() : "";
        if (errorLine) i++;
        failures.push({ test: itemMatch[1], error: errorLine });
      }
    }
  } else if (perTestFailed.size > 0) {
    for (const test of perTestFailed) {
      failures.push({ test, error: "" });
    }
  }

  return {
    suite: "cli-local",
    command: "npm run test:local --workspace=@getpaseo/cli",
    counts: { passed, failed, skipped, total },
    skippedTests: [],
    failures,
  };
}

export function parseCliArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliOptions {
  const options: CliOptions = {
    cli: env.PASEO_TEST_CLI ?? env.PORFFOR_TEST_CLI,
    paseoDir: env.HEXU_PASEO_DIR ? resolve(env.HEXU_PASEO_DIR) : DEFAULT_PASEO_DIR,
    badgeOut: DEFAULT_BADGE_OUT,
    allowFailures: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (!value) throw new Error(`Missing value for ${arg}`);
      return value;
    };
    switch (arg) {
      case "-h":
      case "--help":
        options.help = true;
        break;
      case "--cli":
        options.cli = next();
        break;
      case "--paseo-dir":
        options.paseoDir = resolve(next());
        break;
      case "--badge-out":
        options.badgeOut = resolve(next());
        break;
      case "--summary-out":
        options.summaryOut = resolve(next());
        break;
      case "--from-json":
        options.fromJson = resolve(next());
        break;
      case "--from-log":
        options.fromLog = resolve(next());
        break;
      case "--concurrency": {
        const parsed = Number.parseInt(next(), 10);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          throw new Error("--concurrency must be a positive integer");
        }
        options.concurrency = parsed;
        break;
      }
      case "--allow-failures":
        options.allowFailures = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (options.fromJson && options.fromLog) {
    throw new Error("Specify at most one of --from-json or --from-log");
  }

  return options;
}

function gitShortHead(dir: string): string | undefined {
  const result = spawnSync("git", ["-C", dir, "rev-parse", "--short=9", "HEAD"], {
    encoding: "utf8",
  });
  if (result.status !== 0) return undefined;
  const sha = result.stdout.trim();
  return sha || undefined;
}

function writeJsonFile(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

function printUsage(): void {
  console.log(`Usage: bun scripts/upstream-paseo-tests.ts [options]

Runs the upstream Paseo local CLI suite against a native Porffor binary (or parses a
captured run) and writes a Shields.io endpoint badge JSON file.

Options:
  --cli <path>          Path to native hexu-server binary (defaults to PASEO_TEST_CLI or PORFFOR_TEST_CLI)
  --paseo-dir <path>    Path to the hexu-paseo checkout (default: HEXU_PASEO_DIR or ../hexu-paseo)
  --badge-out <path>    Output path for Shields.io JSON (default: docs/badges/upstream-paseo-tests.json)
  --summary-out <path>  Optional output path for full test summary JSON
  --from-json <path>    Parse an existing run-all.ts --json-output file instead of running tests
  --from-log <path>     Parse a captured run-all.ts log instead of running tests
  --concurrency <n>     Set PASEO_CLI_TEST_CONCURRENCY when running the suite
  --allow-failures      Exit 0 after emitting badge JSON even if tests fail
  -h, --help            Show this help
`);
}

function runSuite(options: CliOptions): { result: SuiteResult; exitCode: number; cliPath: string } {
  if (!options.cli) {
    throw new Error("Set --cli <path>, PASEO_TEST_CLI, or PORFFOR_TEST_CLI (or pass --from-json / --from-log)");
  }
  const cliPath = resolve(options.cli);
  accessSync(cliPath, constants.X_OK);

  const tmpDir = mkdtempSync(join(tmpdir(), "hexu-upstream-cli-"));
  const jsonOutputPath = join(tmpDir, "run-all.json");

  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PASEO_TEST_CLI: cliPath,
    };
    if (options.concurrency !== undefined) {
      env.PASEO_CLI_TEST_CONCURRENCY = String(options.concurrency);
    }

    const proc = spawnSync(
      "npm",
      ["run", "test:local", "--workspace=@getpaseo/cli", "--", "--json-output", jsonOutputPath],
      {
        cwd: options.paseoDir,
        env,
        stdio: "inherit",
      },
    );

    if (proc.error) {
      throw proc.error;
    }

    if (!existsSync(jsonOutputPath)) {
      throw new Error(`Upstream CLI suite exited (${proc.status ?? 1}) without writing ${jsonOutputPath}`);
    }

    const result = parseRunAllJson(readFileSync(jsonOutputPath, "utf8"));
    return { result, exitCode: proc.status ?? 1, cliPath };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function buildSummary(
  result: SuiteResult,
  meta: { paseoCommit?: string; hexuCommit?: string; cliPath?: string; recordedAt?: string } = {},
): SummaryReport {
  return {
    ...result,
    badge: formatBadge(result.counts),
    ...(meta.paseoCommit ? { paseoCommit: meta.paseoCommit } : {}),
    ...(meta.hexuCommit ? { hexuCommit: meta.hexuCommit } : {}),
    ...(meta.cliPath ? { cliPath: meta.cliPath } : {}),
    recordedAt: meta.recordedAt ?? new Date().toISOString(),
  };
}

if (import.meta.main) {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    process.exit(0);
  }

  let result: SuiteResult;
  let exitCode = 0;
  let cliPath: string | undefined;

  if (options.fromJson) {
    result = parseRunAllJson(readFileSync(options.fromJson, "utf8"));
  } else if (options.fromLog) {
    result = parseRunAllLog(readFileSync(options.fromLog, "utf8"));
  } else {
    const run = runSuite(options);
    result = run.result;
    exitCode = run.exitCode;
    cliPath = run.cliPath;
  }

  const badge = formatBadge(result.counts);
  writeJsonFile(options.badgeOut, badge);

  if (options.summaryOut) {
    const summary = buildSummary(result, {
      paseoCommit: gitShortHead(options.paseoDir),
      hexuCommit: gitShortHead(ROOT),
      cliPath,
    });
    writeJsonFile(options.summaryOut, summary);
  }

  console.log(
    `Upstream Paseo CLI tests: ${badge.message} (${badge.color}) -> ${relative(process.cwd(), options.badgeOut) || options.badgeOut}`,
  );

  if (!options.fromJson && !options.fromLog && !options.allowFailures) {
    if (exitCode !== 0 || result.counts.failed > 0 || result.counts.total === 0) {
      process.exit(exitCode || 1);
    }
  }
}
