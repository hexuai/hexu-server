// Run with node scripts/porffor-plugin-error-check.ts <prepared Porffor checkout>.
// An error that a plugin does not handle has to reach the user and leave the app running, and the
// plugin has to describe and run its actions for the Manager.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const compiler = process.argv[2];
assert.ok(compiler, "Pass the prepared Porffor checkout");
const work = mkdtempSync(join(tmpdir(), "porffor-plugin-error-"));

function build(name: string, source: string, manifest?: object) {
  const entry = join(work, name, "index.client.tsx");
  const library = join(work, `${name}.so`);
  mkdirSync(join(work, name));
  writeFileSync(entry, source);
  if (manifest) writeFileSync(join(work, name, "paseo-plugin.json"), JSON.stringify(manifest));
  const result = spawnSync(process.env.NODE ?? "node",
    [resolve(import.meta.dirname, "build-porffor-plugin-so.mjs"), entry, library],
    { encoding: "utf8", timeout: 120_000, env: { ...process.env, PORF_ENTRY: resolve(compiler, "runtime/index.js") } });
  assert.equal(result.status, 0, result.stderr);
  return library;
}

// The library runs in a process of its own, because the fault is that it ends the process.
const host = join(work, "host");
writeFileSync(`${host}.c`, `
#include <dlfcn.h>
#include <stdio.h>
int main(int argc, char** argv) {
  void* library = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
  if (!library) return 2;
  int (*eval)(const char*, char**, size_t*) = dlsym(library, "paseo_plugin_eval");
  printf("[");
  for (int i = 2; i < argc; i++) {
    char* out;
    size_t size;
    int code = eval(argv[i], &out, &size);
    if (i > 2) printf(",");
    if (code) printf("{\\"code\\":%d}", code);
    else fwrite(out, 1, size, stdout);
  }
  printf("]");
  return 0;
}
`);
const compiled = spawnSync(process.env.CC ?? "cc", [`${host}.c`, "-ldl", "-o", host], { encoding: "utf8" });
assert.equal(compiled.status, 0, compiled.stderr);

function evaluate(library: string, inputs: unknown[]) {
  const result = spawnSync(host, [library, ...inputs.map((input) => JSON.stringify(input))], { encoding: "utf8", timeout: 20_000 });
  assert.equal(result.status, 0, `the host process ended: ${result.stderr}`);
  return JSON.parse(result.stdout);
}
const toasts = (run: any) => run.effects.map((effect: any) => [effect.variant, effect.message]);

try {
  const plugin = build("errors", `
    export default function contribute(client) {
      const command = (name, onSubmit) => client.addSlashCommand({ name, description: name, onSubmit });
      command("async", async () => { throw new Error("Sign in first"); });
      command("two", () => { void Promise.reject(new Error("one")); void Promise.reject(new Error("two")); });
      command("later", () => { void Promise.resolve().then(() => null.x); });
      command("fine", async () => {});
    }`);
  const run = (id: string) => ({ event: { kind: "command", id, value: "" } });
  const [, one, quiet, two, later, fine] = evaluate(plugin, [{}, run("/async"), {}, run("/two"), run("/later"), run("/fine")]);
  assert.match(JSON.stringify(toasts(one)), /Sign in first/);
  assert.equal(one.effects.length, 1, "one error shows once");
  assert.deepEqual(toasts(quiet), []);
  assert.deepEqual(toasts(two).map((toast: string[]) => toast[1]).sort(), ["Plugin error: one", "Plugin error: two"]);
  assert.equal(toasts(later).length, 1);
  assert.deepEqual(toasts(fine), []);
  assert.equal(fine.commands.length, 4, "the plugin still draws");

  const broken = build("broken", `const missing = null; const value = missing.name; export default function contribute() { return value; }`);
  assert.deepEqual(evaluate(broken, [{}, {}]), [{ code: -3 }, { code: -3 }]);
  console.log("ok: plugin errors reach the user and the process goes on");

  const actions = build("actions", `
    import { defineRpc, defineSettings } from "@getpaseo/plugin";
    import { z } from "zod";
    defineRpc({ name: "notes.list", input: z.object({ max: z.number().int().min(1).default(5), tag: z.enum(["a", "b"]).optional() }) });
    defineRpc({ name: "notes.delete-all", input: z.object({}) });
    defineRpc({ name: "notes.secret", input: z.object({}) });
    defineSettings({ id: "prefs", schema: z.object({ name: z.string() }) });
    export default function contribute(client) {
      client.addSlashCommand({ name: "fail", description: "Fails", onSubmit: async () => { throw new Error("no"); } });
    }`, { id: "actions", managerActions: { "notes.list": { description: "List notes", effect: "read" }, "notes.secret": { hidden: true } } });
  const act = (id: string, input: unknown, call: number) => ({ event: { kind: "act", id, input, call } });
  const answers = (run: any) => run.effects.filter((effect: any) => effect.kind === "answer");
  const [, described, asks, unknown, failed] = evaluate(actions, [
    {}, { event: { kind: "describe", call: 7 } }, act("notes.list", { max: 2 }, 8), act("nothing", {}, 9), act("/fail", {}, 10),
  ]);
  const [{ call, output }] = answers(described);
  assert.equal(call, 7);
  const offered = Object.fromEntries(output.actions.map((action: any) => [action.id, action]));
  assert.deepEqual(offered["notes.list"], {
    id: "notes.list", title: "Notes list", description: "List notes", effect: "read",
    input: { type: "object", properties: { max: { type: "integer", minimum: 1, default: 5 }, tag: { enum: ["a", "b"] } } },
  });
  assert.equal(offered["notes.delete-all"].effect, "change", "an action that is not declared counts as a change");
  assert.equal(offered["notes.secret"], undefined);
  assert.equal(offered["settings.prefs.read"].effect, "read");
  assert.equal(offered["settings.prefs.change"].effect, "change");
  assert.equal(offered["/fail"].effect, "change", "a command is an action");
  const request = asks.effects.find((effect: any) => effect.kind === "rpc");
  assert.deepEqual([request.method, request.input], ["notes.list", { max: 2 }]);
  assert.deepEqual(answers(asks), [], "the answer waits for the server");
  assert.deepEqual(answers(unknown), [{ kind: "answer", call: 9, error: "The plugin has no action nothing" }]);
  assert.deepEqual(answers(failed), [{ kind: "answer", call: 10, error: "no" }], "a failed command is no success");
  console.log("ok: the plugin describes and runs its actions");
} finally {
  rmSync(work, { recursive: true, force: true });
}
