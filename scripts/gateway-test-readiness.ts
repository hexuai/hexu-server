import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export async function waitForGateway(child: ChildProcess, home: string): Promise<string> {
  const signal = AbortSignal.timeout(45_000);
  for (;;) {
    assert.equal(child.exitCode, null, "gateway exited before daemon readiness");
    const lock = await readFile(join(home, "paseo.pid"), "utf8").catch((error) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    if (lock) {
      const { pid, listen } = JSON.parse(lock);
      // The listener can already answer HTTP health while the worker is still loading plugins.
      // The supervisor publishes the endpoint only after WebSocket sessions are accepted.
      if (pid === child.pid && typeof listen === "string") {
        const port = Number(/^127\.0\.0\.1:(\d+)$/.exec(listen)?.[1]);
        assert.ok(port > 1024 && port !== 6767, `unexpected test endpoint ${listen}`);
        return listen;
      }
    }
    await delay(50, undefined, { signal });
  }
}
