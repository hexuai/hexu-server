// Lets Node resolve the @xterm packages from the working directory, for xterm-smoke.mjs.
import { createRequire, registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(join(process.cwd(), "package.json"));
const urls = new Map(["@xterm/headless", "@xterm/addon-serialize", "@xterm/addon-unicode-graphemes"]
  .map((name) => [name, pathToFileURL(require.resolve(name)).href]));
registerHooks({
  resolve: (name, context, next) =>
    urls.has(name) ? { url: urls.get(name), shortCircuit: true } : next(name, context),
});
