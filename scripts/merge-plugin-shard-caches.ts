import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./plugin-precompile-cache.ts";

const [source, destination, countArg] = process.argv.slice(2);
const count = Number(countArg);
if (!source || !destination || !Number.isSafeInteger(count) || count < 1) {
  throw new Error("usage: merge-plugin-shard-caches.ts <artifact-directory> <cache-directory> <shard-count>");
}

const shards = readdirSync(source, { withFileTypes: true });
if (shards.length !== count || shards.some((shard) => !shard.isDirectory())) {
  throw new Error(`Expected ${count} plugin shard artifacts in ${source}`);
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
