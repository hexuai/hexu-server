// Prints license notices for the Rust launcher crates resolved for the given target.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const LICENSE_NAME = /(.*licen[sc]e|copying|notice)(?!.*\.(rs|py|json)$)/i;

interface Package {
  name: string;
  version: string;
  license?: string | null;
  repository?: string | null;
  manifest_path: string;
}

function licenseFiles(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && LICENSE_NAME.test(entry.name))
      .map((entry) => join(dir, entry.name))
      .sort();
  } catch {
    return [];
  }
}

const target = process.argv[2];
const args = ["metadata", "--locked", "--format-version", "1"];
if (target) args.push("--filter-platform", target);

const metadata = JSON.parse(
  execFileSync("cargo", args, { cwd: ROOT, encoding: "utf8" }),
) as { packages: Package[] };

const seen = new Map<string, string>();
const out: string[] = [];

for (const pkg of metadata.packages.sort(
  (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
)) {
  const folder = dirname(pkg.manifest_path);
  if (folder === ROOT) continue;

  const owner = `${pkg.name} ${pkg.version}`;
  out.push(
    "=".repeat(80),
    `${owner} (${pkg.license || "see below"}) ${pkg.repository || ""}`.trimEnd(),
    "",
  );

  let files = licenseFiles(folder);
  if (files.length === 0) {
    const parent = dirname(folder);
    const grandparent = dirname(parent);
    files = [...licenseFiles(parent), ...licenseFiles(grandparent)];
  }
  if (files.length === 0) {
    out.push("The package has no license file.", "");
    continue;
  }

  for (const file of files) {
    const name = basename(file);
    const text = readFileSync(file, "utf8").trim();
    const existing = seen.get(text);
    if (existing) {
      out.push(`${name}: same text as ${existing}`, "");
    } else {
      seen.set(text, `${owner} ${name}`);
      out.push(`${name}:`, "", text, "");
    }
  }
}

process.stdout.write(out.join("\n"));
