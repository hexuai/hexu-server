import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { deriveStreamTurnTiming as baseline } from "./packages/app/src/timeline/turn-time";
import { deriveStreamTurnTiming as candidate } from "./packages/app/src/timeline/turn-time-candidate";
import type { StreamItem } from "./packages/app/src/types/stream";

function row(
  kind: "user_message" | "assistant_message",
  index: number,
  id = String(index),
  turnId?: string,
): StreamItem {
  return { kind, id, turnId, text: id, timestamp: new Date(index * 100) };
}

const completedPrefix = [row("user_message", 1, "first"), row("assistant_message", 2, "done")];
const openPrompt = row("user_message", 3, "open");

function openTail(size: number): StreamItem[] {
  return [
    ...completedPrefix,
    openPrompt,
    ...Array.from({ length: size }, (_, index) => row("assistant_message", index + 4)),
  ];
}

function differential() {
  let seed = 51;
  function random(limit: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % limit;
  }

  function rows(count: number, offset: number): StreamItem[] {
    return Array.from({ length: count }, (_, index) =>
      row(
        random(7) === 0 ? "user_message" : "assistant_message",
        offset + index,
        String(random(25)),
        random(6) < 2 ? String(random(4)) : undefined,
      ),
    );
  }

  const inputs = [openTail(0), openTail(100), openTail(10000), ...Array.from(
    { length: 1000 }, () => rows(random(50), 0),
  )];
  let cases = 0;
  for (const tail of inputs) {
    const observedLeft = new Map();
    const observedRight = new Map();
    for (const head of [
      [], [row("assistant_message", 30000, "head")],
      [row("assistant_message", 30000, "head"), row("user_message", 30001)],
      rows(random(30), 100),
    ]) {
      for (const isTurnActive of [true, false]) {
        const input = { tail, head, isTurnActive, activeTurnStartedAt: openPrompt.timestamp };
        for (let repetition = 0; repetition < 2; repetition += 1) {
          const left = baseline(input);
          const right = candidate(input);
          assert.equal(left.runningStartedAt, right.runningStartedAt);
          assert.equal(left.byItemId.size, right.byItemId.size);
          assert.deepEqual([...left.byItemId], [...right.byItemId]);
          for (const id of ["done", "head", "4", "missing"]) {
            assert.equal(left.byItemId.has(id), right.byItemId.has(id));
            assert.deepEqual(left.byItemId.get(id), right.byItemId.get(id));
          }
          assert.equal(observedLeft.get(left.byItemId), observedRight.get(right.byItemId));
          observedLeft.set(left.byItemId, cases);
          observedRight.set(right.byItemId, cases);
          cases += 1;
        }
      }
    }
  }
  console.log(JSON.stringify({ differentialCases: cases, seed: 51 }));
}

function benchmark(variant: "baseline" | "candidate", size: number, iterations: number, headSize: number) {
  const derive = variant === "baseline" ? baseline : candidate;
  const tail = openTail(size);
  const heads = Array.from({ length: 128 }, (_, revision) =>
    Array.from({ length: headSize }, (_, index) =>
      row("assistant_message", size + revision + index + 4, "head-" + index),
    ),
  );
  function run(count: number): number {
    let checksum = 0;
    for (let iteration = 0; iteration < count; iteration += 1) {
      const result = derive({
        tail,
        head: heads[iteration & 127],
        isTurnActive: true,
        activeTurnStartedAt: openPrompt.timestamp,
      });
      checksum += result.byItemId.get("done")?.durationMs ?? 0;
    }
    return checksum;
  }
  assert.equal(run(1000), 100_000);
  globalThis.gc?.();
  const startCpu = process.cpuUsage();
  const start = performance.now();
  const checksum = run(iterations);
  const elapsedMs = performance.now() - start;
  const cpu = process.cpuUsage(startCpu);
  assert.equal(checksum, iterations * 100);
  return {
    variant, tailRows: size, headRows: headSize, iterations, elapsedMs,
    cpuUs: cpu.user + cpu.system, maxRssKiB: process.resourceUsage().maxRSS, checksum,
  };
}

const [mode, size, iterations, headSize, resultFile] = process.argv.slice(2);
if (mode === "verify") {
  differential();
} else {
  assert.ok(mode === "baseline" || mode === "candidate");
  const result = benchmark(mode, Number(size), Number(iterations), headSize === undefined ? 1 : Number(headSize));
  const json = JSON.stringify(result);
  if (resultFile) writeFileSync(resultFile, json);
  else console.log(json);
}
