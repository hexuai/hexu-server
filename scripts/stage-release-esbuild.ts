import { copyFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const [paseo, output] = process.argv.slice(2);
if (!paseo || !output) throw new Error("usage: stage-release-esbuild.ts <hexu-paseo> <output>");
const require = createRequire(join(resolve(paseo), "packages/server/package.json"));
copyFileSync(require.resolve("esbuild"), output);
