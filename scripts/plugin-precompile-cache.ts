import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const digestSize = 32;

export function sha256(contents: string | Buffer): Buffer {
  return createHash("sha256").update(contents).digest();
}

export interface PluginArtifactCache {
  root: string;
  fingerprint: string;
  previousRoot?: string;
}

function readEntry(root: string, key: string): Buffer | undefined {
  try {
    const record = readFileSync(join(root, key));
    if (record.length > digestSize && sha256(record.subarray(digestSize)).equals(record.subarray(0, digestSize))) {
      return record;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`Could not read plugin cache entry ${key}: ${error}`);
    }
  }
}

function saveEntry(root: string, key: string, record: Buffer): void {
  let pending: string | undefined;
  try {
    mkdirSync(root, { recursive: true });
    pending = mkdtempSync(join(root, ".write-"));
    const temp = join(pending, "artifact");
    writeFileSync(temp, record);
    renameSync(temp, join(root, key));
  } catch (error) {
    console.warn(`Could not save plugin cache entry ${key}: ${error}`);
  } finally {
    if (pending) rmSync(pending, { force: true, recursive: true });
  }
}

function entryKey(cache: PluginArtifactCache, input: string): string {
  return sha256(JSON.stringify([cache.fingerprint, input])).toString("hex");
}

export function restorePlugin(cache: PluginArtifactCache | undefined, input: string, output: string): boolean {
  if (!cache) return false;
  const key = entryKey(cache, input);
  const current = readEntry(cache.root, key);
  const record = current ?? (cache.previousRoot && readEntry(cache.previousRoot, key));
  if (!record) return false;
  writeFileSync(output, record.subarray(digestSize), { mode: 0o755 });
  if (!current) saveEntry(cache.root, key, record);
  return true;
}

export async function buildOrRestore(
  cache: PluginArtifactCache | undefined,
  input: string,
  output: string,
  build: () => void | Promise<void>,
): Promise<boolean> {
  if (restorePlugin(cache, input, output)) return true;
  await build();
  if (cache) {
    const payload = readFileSync(output);
    saveEntry(cache.root, entryKey(cache, input), Buffer.concat([sha256(payload), payload]));
  }
  return false;
}
