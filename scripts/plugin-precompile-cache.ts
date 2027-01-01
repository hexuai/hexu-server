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
}

export async function buildOrRestore(
  cache: PluginArtifactCache | undefined,
  input: string,
  output: string,
  build: () => void | Promise<void>,
): Promise<boolean> {
  if (!cache) {
    await build();
    return false;
  }

  const key = sha256(JSON.stringify([cache.fingerprint, input])).toString("hex");
  const cached = join(cache.root, key);
  let record: Buffer | undefined;
  try {
    record = readFileSync(cached);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`Could not read plugin cache entry ${key}: ${error}`);
    }
  }
  if (record && record.length > digestSize) {
    const payload = record.subarray(digestSize);
    if (sha256(payload).equals(record.subarray(0, digestSize))) {
      writeFileSync(output, payload, { mode: 0o755 });
      return true;
    }
  }

  await build();
  let pending: string | undefined;
  try {
    mkdirSync(cache.root, { recursive: true });
    pending = mkdtempSync(join(cache.root, ".write-"));
    const payload = readFileSync(output);
    const temp = join(pending, "artifact");
    writeFileSync(temp, Buffer.concat([sha256(payload), payload]));
    renameSync(temp, cached);
  } catch (error) {
    console.warn(`Could not save plugin cache entry ${key}: ${error}`);
  } finally {
    if (pending) rmSync(pending, { force: true, recursive: true });
  }
  return false;
}
