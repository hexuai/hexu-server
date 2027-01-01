// Bundled with the plugin. The client sends only a single-use ticket to the local service.
import { existsSync } from "node:fs";
import { lstat, mkdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";

const files = {
  claude: ".credentials.json",
  codex: "auth.json",
  grok: "auth.json",
  antigravity: ".gemini/antigravity-cli/antigravity-oauth-token",
  muse: "muse/auth.json",
};

type Family = keyof typeof files;

export function signInTicket(data: string, ticket: string) {
  const match = /^setup-([a-z]+)-[a-f0-9]{32}$/.exec(ticket);
  if (!match || !Object.hasOwn(files, match[1])) return null;
  const family = match[1] as Family;
  const candidates = [data];
  const parent = dirname(data);
  const root = dirname(parent);
  if (parent.endsWith("/subscriptions") || parent.endsWith("\\subscriptions")) {
    candidates.push(join(root, "paseo-subscriptions", "data"));
  } else if (parent.endsWith("/paseo-subscriptions") || parent.endsWith("\\paseo-subscriptions")) {
    candidates.push(join(root, "subscriptions", "data"));
  }
  const base = candidates.find((candidate) => existsSync(join(candidate, ticket))) ?? data;
  const dir = join(base, ticket);
  const source = join(dir, "auth");
  return {
    family,
    async consume(home: string) {
      const folder = await lstat(dir);
      const file = await lstat(source);
      if (!folder.isDirectory() || !file.isFile() || file.nlink !== 1 ||
          (process.platform !== "win32" && ((folder.mode & 0o777) !== 0o700 || (file.mode & 0o777) !== 0o600))) {
        throw new Error("This sign-in is not private.");
      }
      const profile = join(dir, "profile");
      const metadata = family === "claude" && await lstat(profile).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
        return null;
      });
      if (metadata && (!metadata.isFile() || metadata.nlink !== 1 ||
          (process.platform !== "win32" && (metadata.mode & 0o777) !== 0o600))) {
        throw new Error("This profile is not private.");
      }
      await mkdir(home, { mode: 0o700 });
      if (metadata) await rename(profile, join(home, ".claude.json"));
      const parts = files[family].split("/");
      let target = home;
      for (const part of parts.slice(0, -1)) {
        target = join(target, part);
        await mkdir(target, { mode: 0o700 });
      }
      await rename(source, join(home, files[family]));
    },
  };
}
