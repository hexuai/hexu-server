// Prints license notices for the crates of the Rust launcher, and of other programs in the package.
//   single-licenses.ts [target] [Cargo.toml ...]
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const LICENSE_NAME = /(.*licen[sc]e|copying|notice)(?!.*\.(rs|py|json)$)/i;

interface Package {
  id: string;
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

const [target, ...manifests] = process.argv.slice(2);
const packages = new Map<string, Package>();
for (const manifest of [join(ROOT, "Cargo.toml"), ...manifests.map((path) => resolve(path))]) {
  const args = ["metadata", "--locked", "--format-version", "1", "--manifest-path", manifest];
  if (target) args.push("--filter-platform", target);
  const metadata = JSON.parse(
    execFileSync("cargo", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }),
  ) as { packages: Package[]; workspace_members: string[] };
  for (const pkg of metadata.packages) {
    if (!metadata.workspace_members.includes(pkg.id)) packages.set(pkg.id, pkg);
  }
}

const seen = new Map<string, string>();
const out: string[] = [];

for (const pkg of [...packages.values()].sort(
  (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
)) {
  const folder = dirname(pkg.manifest_path);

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
