import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "porffor-fs-watch-"));
const events = [];
const deadline = setTimeout(() => assert.fail(`a file event did not arrive (seen: ${JSON.stringify(events)})`), 5000);
let wake = () => {};
// Unreferenced: only the deadline timer keeps the process alive, as in the daemon.
const watcher = fs.watch(directory, { persistent: false }, (type, name) => {
  events.push(`${type} ${typeof name === "string" ? name.normalize("NFC") : name}`);
  wake();
});
if (process.platform === "darwin") {
  // macOS FSEvents starts its background stream asynchronously.
  await new Promise((resolve) => setTimeout(resolve, 150));
}
const seen = async (...expected) => {
  while (!expected.some((event) => events.includes(event))) await new Promise((resolve) => { wake = resolve; });
  events.length = 0;
};

try {
  const missing = path.join(directory, "missing");
  let error;
  try { fs.watch(missing); } catch (caught) { error = caught; }
  assert.equal(error?.code, "ENOENT");
  assert.equal(error.syscall, "watch");
  assert.equal(error.filename, missing);

  const file = path.join(directory, "zażółć.txt");
  const created = seen("rename zażółć.txt");
  fs.writeFileSync(file, "");
  await created;
  // macOS FSEvents keeps the create flag set on rapid writes, reporting rename or change.
  const changed = process.platform === "darwin"
    ? seen("change zażółć.txt", "rename zażółć.txt")
    : seen("change zażółć.txt");
  fs.writeFileSync(file, "text");
  await changed;
  const deleted = seen("rename zażółć.txt");
  fs.unlinkSync(file);
  await deleted;

  // Closing drops events that are already queued.
  const closed = new Promise((resolve) => watcher.once("close", resolve));
  fs.writeFileSync(file, "late");
  watcher.close();
  watcher.close();
  await closed;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(events, []);
} finally {
  clearTimeout(deadline);
  fs.rmSync(directory, { recursive: true, force: true });
}

// Neither an unreferenced nor a closed watcher may keep the process running.
fs.watch(os.tmpdir()).unref();
console.log("Native file watching checks passed");
