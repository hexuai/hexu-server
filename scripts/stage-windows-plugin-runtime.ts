import { cpSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const [source, destination] = process.argv.slice(2);
if (!source || !destination) {
  throw new Error("usage: stage-windows-plugin-runtime.ts <runtime> <destination>");
}
const sdk = join(resolve(source), "sdk");
const sdkLinks = join(sdk, "node_modules", "@getpaseo");
const targetLinks = join(resolve(destination), "sdk", "node_modules", "@getpaseo");

// Junctions point to the build runner's checkout. Ship the available packages
// as ordinary directories so the runtime can move to a different machine.
cpSync(resolve(source), resolve(destination), {
  recursive: true,
  filter: (entry) => dirname(entry) !== sdkLinks,
});
mkdirSync(targetLinks, { recursive: true });
for (const name of ["client", "plugin", "protocol", "relay"]) {
  const pkg = join(sdk, "packages", name);
  if (existsSync(pkg)) cpSync(pkg, join(targetLinks, name), { recursive: true });
}
