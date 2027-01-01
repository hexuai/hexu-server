// Adds the compiler for plugin UIs to the plugin-runtime folder of a release, beside the programs it runs.
//   stage-plugin-ui-compiler.ts <plugin-runtime>
import { copyFileSync, cpSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

const [runtime] = process.argv.slice(2).map((path) => resolve(path));
if (!runtime) throw new Error("usage: stage-plugin-ui-compiler.ts <plugin-runtime>");
const exe = process.platform === "win32" ? ".exe" : "";
for (const program of ["esbuild", "porf"]) {
  const file = join(runtime, program + exe);
  if (!existsSync(file)) throw new Error(`The plugin UI compiler needs ${file}`);
}
const script = "build-porffor-plugin-so.mjs";
copyFileSync(join(import.meta.dirname, script), join(runtime, script));
cpSync(join(import.meta.dirname, "plugin-host"), join(runtime, "plugin-host"), { recursive: true });
