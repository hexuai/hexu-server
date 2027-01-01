import assert from "node:assert/strict";
import { spawn } from "./pty.mjs";

const isWin = process.platform === "win32";

/** Resolves with command output and exit status. `react` receives output so far. */
function run(file, args, react) {
  const pty = spawn(file, args);
  let output = "";
  return new Promise((resolve, reject) => {
    const limit = setTimeout(() => {
      pty.kill("SIGKILL");
      reject(new Error(`PTY timed out: ${args.at(-1)}`));
    }, 10_000);
    pty.onData(data => {
      output += data;
      react?.(pty, output);
    });
    pty.onExit(exit => {
      clearTimeout(limit);
      resolve({ output, ...exit });
    });
  });
}
const shell = (script, react) => run("/bin/sh", ["-c", script], react);

let sent = false;
const answer = (pty, output) => {
  if (sent || !output.includes("ready")) return;
  sent = true;
  pty.resize(100, 40);
  pty.write(isWin ? "porffor\r\n" : "porffor\n");
};
const first = isWin
  ? await run("cmd.exe", ["/V:ON", "/Q", "/C", "echo ready && set /p line= && echo received: !line!"], answer)
  : await shell("stty -echo; echo ready; read line; stty size; printf 'received: %s\\n' \"$line\"", answer);
assert.equal(first.exitCode, 0);
if (!isWin) assert.ok(first.output.includes("40 100"));
assert.ok(first.output.includes("received: porffor"), `unexpected PTY output: ${JSON.stringify(first.output)}`);

if (!isWin) {
  const long = await shell("i=0; while [ $i -lt 20000 ]; do echo \"line $i é\"; i=$((i+1)); done; exit 3");
  assert.equal(long.exitCode, 3);
  // macOS sometimes sends the carriage return of a line twice, which a terminal shows as one.
  const output = process.platform === "darwin" ? long.output.replaceAll("\r\r\n", "\r\n") : long.output;
  const lines = output.split("\r\n");
  assert.equal(lines.length, 20001);
  lines.pop();
  const wrong = lines.findIndex((line, i) => line !== `line ${i} é`);
  assert.equal(wrong, -1, `output is lost or out of order: ${JSON.stringify(lines[wrong])}`);

  // More than the terminal takes at once.
  let pasted = false;
  const paste = await shell("stty -echo -icanon; echo ready; head -c 300000 | cksum", (pty, output) => {
    if (pasted || !output.includes("ready")) return;
    pasted = true;
    pty.write("0123456789".repeat(30_000));
  });
  assert.ok(paste.output.includes(" 300000"), paste.output);

  // The shell ends while a background process still has the terminal open.
  const left = await shell("sleep 5 & echo left; exit 4");
  assert.deepEqual([left.exitCode, left.output], [4, "left\r\n"]);

  // The terminal closes long before the end.
  const closed = await shell("echo closing; exec </dev/null >/dev/null 2>&1; sleep 0.3; exit 5");
  assert.deepEqual([closed.exitCode, closed.output], [5, "closing\r\n"]);

  const killed = await shell("echo up; sleep 60", pty => pty.kill("SIGTERM"));
  assert.equal(killed.signal, 15);

  assert.throws(() => spawn("/does/not/exist", []), /PTY spawn failed/);
}
console.log("PTY spawn, I/O, resize, and exit passed");
