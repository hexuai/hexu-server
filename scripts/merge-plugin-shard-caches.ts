import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "./plugin-precompile-cache.ts";

export function mergePluginShardCaches(
  source: string,
  destination: string,
  count: number,
  { allowMissing = false } = {},
): number {
  if (!Number.isSafeInteger(count) || count < (allowMissing ? 0 : 1)) {
    throw new Error(`Invalid expected plugin shard count: ${count}`);
  }

  let shards;
  try {
    shards = readdirSync(source, { withFileTypes: true });
  } catch (error) {
    if (!allowMissing || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    shards = [];
  }
  if (shards.length > count || (!allowMissing && shards.length !== count) ||
      shards.some((shard) => !shard.isDirectory())) {
    throw new Error(`Expected ${count} plugin shard artifacts in ${source}; found ${shards.length}`);
  }
  mkdirSync(destination, { recursive: true });
  for (const shard of shards) {
    const directory = join(source, shard.name);
    const entries = readdirSync(directory, { withFileTypes: true });
    if (!entries.some((entry) => entry.name === "shard" && entry.isFile())) {
      throw new Error(`Missing completion marker for ${shard.name}`);
    }
    for (const entry of entries) {
      if (entry.name === "shard") continue;
      if (!entry.isFile() || !/^[a-f0-9]{64}$/.test(entry.name)) {
        throw new Error(`Unexpected cache entry ${entry.name} in ${shard.name}`);
      }
      const record = readFileSync(join(directory, entry.name));
      if (record.length <= 32 || !sha256(record.subarray(32)).equals(record.subarray(0, 32))) {
        throw new Error(`Invalid cache digest for ${entry.name} in ${shard.name}`);
      }
      writeFileSync(join(destination, entry.name), record, { flag: "wx" });
    }
  }

  return shards.length;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [source, destination, countArg, mode, ...extra] = process.argv.slice(2);
  const allowMissing = mode === "--allow-missing";
  if (!source || !destination || countArg === undefined ||
      (mode !== undefined && !allowMissing) || extra.length) {
    throw new Error("usage: merge-plugin-shard-caches.ts <artifact-directory> <cache-directory> <shard-count> [--allow-missing]");
  }

  // An optional macOS planner can fail before producing any outputs.
  const count = allowMissing && countArg === "" ? 0 : Number(countArg || NaN);
  const merged = mergePluginShardCaches(source, destination, count, { allowMissing });
  const complete = count > 0 && merged === count;
  console.log(`Merged ${merged} of ${count} expected plugin shard artifacts`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `complete=${complete}\n`);
  }
}
