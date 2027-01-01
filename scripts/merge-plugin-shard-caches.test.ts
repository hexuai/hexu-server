import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { mergePluginShardCaches } from "./merge-plugin-shard-caches.ts";
import { sha256 } from "./plugin-precompile-cache.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "plugin-shards-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const source = join(root, "artifacts");
  const destination = join(root, "cache");

  function shard(name: string) {
    const path = join(source, name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "shard"), name);
    return path;
  }

  return { source, destination, shard };
}

const key = "a".repeat(64);
const payload = Buffer.from("compiled plugin");
const record = Buffer.concat([sha256(payload), payload]);
const allowMissing = { allowMissing: true };

test("merges complete shards without copying the markers", (t) => {
  const { source, destination, shard } = fixture(t);
  shard("plan");
  writeFileSync(join(shard("dirty-plugin"), key), record);
  assert.equal(mergePluginShardCaches(source, destination, 2), 2);
  assert.deepEqual(readdirSync(destination), [key]);
  assert.deepEqual(readFileSync(join(destination, key)), record);
});

test("a cancelled shard fails strict merging and permits macOS fallback", (t) => {
  const { source, destination, shard } = fixture(t);
  writeFileSync(join(shard("plan"), key), record);
  assert.throws(() => mergePluginShardCaches(source, destination, 2), /Expected 2.*found 1/);
  assert.equal(mergePluginShardCaches(source, destination, 2, allowMissing), 1);
  assert.deepEqual(readFileSync(join(destination, key)), record);
});

test("macOS can start with an empty cache when no shards were downloaded", (t) => {
  const { source, destination } = fixture(t);
  assert.equal(mergePluginShardCaches(source, destination, 0, allowMissing), 0);
  assert.deepEqual(readdirSync(destination), []);
});

test("partial merging still rejects malformed artifacts", (t) => {
  const { source, destination, shard } = fixture(t);
  const path = shard("dirty-plugin");
  rmSync(join(path, "shard"));
  assert.throws(() => mergePluginShardCaches(source, destination, 2, allowMissing), /Missing completion marker/);
  writeFileSync(join(path, "shard"), "dirty-plugin");
  writeFileSync(join(path, key), Buffer.alloc(33));
  assert.throws(() => mergePluginShardCaches(source, destination, 2, allowMissing), /Invalid cache digest/);
  assert.deepEqual(readdirSync(destination), []);
});

test("partial merging rejects extra shards and duplicate cache keys", (t) => {
  const { source, destination, shard } = fixture(t);
  writeFileSync(join(shard("plan"), key), record);
  writeFileSync(join(shard("dirty-plugin"), key), record);
  assert.throws(() => mergePluginShardCaches(source, destination, 1, allowMissing), /Expected 1.*found 2/);
  assert.throws(() => mergePluginShardCaches(source, destination, 3, allowMissing), { code: "EEXIST" });
});
