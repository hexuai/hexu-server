// Apply the native launch/bind adapter only to disposable compiler inputs.
// Keep module resolution rooted in the backend's installed dependencies.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const source = resolve(process.argv[2]);
const stage = "builds/gateway";
const dest = join(root, stage);
rmSync(dest, { recursive: true, force: true });
for (const dir of ["packages/cli/src", "packages/server/src", "packages/server/scripts"]) {
  cpSync(join(source, dir), join(dest, dir), { recursive: true });
}
for (const dir of [".", "packages/cli", "packages/server"]) {
  cpSync(join(source, dir, "package.json"), join(dest, dir, "package.json"));
  const modules = join(source, dir, "node_modules");
  if (existsSync(modules)) symlinkSync(modules, join(dest, dir, "node_modules"), "junction");
}
execFileSync("git", ["apply", "--no-index", "--ignore-space-change", "--directory=" + stage, "porffor/gateway.patch"], {
  cwd: root,
  stdio: "inherit",
});
