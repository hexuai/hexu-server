// Run with node scripts/porffor-plugin-examples-check.ts <prepared Porffor checkout>.
// Compiles the examples for each SDK and uses them the same way, against their own server code.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const compiler = process.argv[2];
assert.ok(compiler, "Pass the prepared Porffor checkout");
const root = resolve(import.meta.dirname, "..");
const paseoDir = resolve(process.env.HEXU_PASEO_DIR || join(root, "../hexu-paseo"));
const modules = join(paseoDir, "node_modules");
const work = mkdtempSync(join(tmpdir(), "porffor-plugin-examples-"));
const env = {
  ...process.env,
  PORF_ENTRY: resolve(compiler, "runtime/index.js"),
  NODE_PATH: [modules, process.env.NODE_PATH].filter(Boolean).join(delimiter),
  PATH: [join(modules, ".bin"), process.env.PATH].join(delimiter),
};
const run = promisify(execFile);

// Reads one input per line and writes the size of each output before it.
writeFileSync(join(work, "host.c"), `
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdio.h>
#include <string.h>
int main(int argc, char** argv) {
  void* library = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
  if (!library) return 2;
  int (*eval)(const char*, char**, size_t*) = dlsym(library, "paseo_plugin_eval");
  char* line = 0;
  size_t room = 0;
  while (getline(&line, &room, stdin) > 0) {
    char* out;
    size_t size;
    line[strcspn(line, "\\n")] = 0;
    if (eval(line, &out, &size)) return 3;
    printf("%zu\\n", size);
    fwrite(out, 1, size, stdout);
    fflush(stdout);
  }
  return 0;
}
`);
execFileSync(process.env.CC ?? "cc", [join(work, "host.c"), "-ldl", "-o", join(work, "host")]);
writeFileSync(join(work, "sdk.mjs"), "export const defineRpc = (definition) => definition;\nexport const defineSettings = defineRpc;\n");

type Handler = { input: { parse(value: unknown): unknown }; output: { parse(value: unknown): unknown }; run(input: unknown): Promise<unknown> };
async function server(dir: string, name: string) {
  const file = join(work, `${name}.server.mjs`);
  await run("esbuild", [join(dir, "index.server.ts"), "--bundle", "--platform=node", "--format=esm",
    `--alias:@getpaseo/plugin=${join(work, "sdk.mjs")}`, `--outfile=${file}`], { env });
  const handlers = new Map<string, Handler>();
  const settings = new Map<string, { parse(value: unknown): unknown; values: unknown; revision: number }>();
  (await import(pathToFileURL(file).href)).default({
    registerSettings: ({ id, schema }: { id: string; schema: Handler["input"] }) => {
      const setting = { parse: (value: unknown) => schema.parse(value), values: schema.parse({}), revision: 1 };
      settings.set(id, setting);
      return { read: () => ({ status: "ready", values: setting.values, revision: String(setting.revision) }) };
    },
    handle: (rpc: any, handle: any) => handlers.set(rpc.name, { input: rpc.input, output: rpc.output, run: (input) => handle(input, {}) }),
  });
  return async (method: string, input: unknown) => {
    const match = /^settings\.([^.]+)\.(read|write)$/.exec(method);
    const setting = match && settings.get(match[1]);
    if (match && setting) {
      if (match[2] === "write") {
        const write = input as { revision: string; values: unknown };
        if (write.revision !== String(setting.revision)) return { status: "conflict", error: "Settings changed on another client." };
        setting.values = setting.parse(write.values);
        setting.revision++;
      }
      return { status: match[2] === "write" ? "saved" : "ready", values: setting.values, revision: String(setting.revision) };
    }
    const handler = handlers.get(method);
    assert.ok(handler, `${name} asks for ${method}, which its server lacks`);
    return handler.output.parse(await handler.run(handler.input.parse(input)));
  };
}

function start(library: string) {
  const child = spawn(join(work, "host"), [library], { stdio: ["pipe", "pipe", "inherit"], timeout: 60_000 });
  let buffer = Buffer.alloc(0);
  let wake = () => {};
  let ended = false;
  child.stdout.on("data", (chunk) => { buffer = Buffer.concat([buffer, chunk]); wake(); });
  child.on("exit", () => { ended = true; wake(); });
  return {
    stop: () => child.stdin.end(),
    async draw(input: object): Promise<any> {
      child.stdin.write(JSON.stringify({ agents: {}, workspaces: {}, settings: {}, answers: [], ...input }) + "\n");
      for (;;) {
        const at = buffer.indexOf(10);
        const end = at + 1 + Number(buffer.subarray(0, at));
        if (at >= 0 && buffer.length >= end) {
          const output = buffer.subarray(at + 1, end).toString();
          buffer = buffer.subarray(end);
          return JSON.parse(output);
        }
        assert.ok(!ended, "the plugin ended its process");
        await new Promise<void>((done) => { wake = done; });
      }
    },
  };
}

function find(tree: unknown, test: (node: any) => boolean): any {
  if (typeof tree !== "object" || tree === null) return undefined;
  if (!Array.isArray(tree) && test(tree)) return tree;
  for (const child of Object.values(tree)) {
    const found = find(child, test);
    if (found) return found;
  }
  return undefined;
}

async function exercise(name: string, entry: string, screenId: string, scenario: (session: Session) => Promise<void>) {
  const dir = join(root, "examples/plugins", name);
  const label = name + ":" + entry;
  const library = join(work, name.replaceAll("/", "-") + "-" + entry.replaceAll("/", "-") + ".so");
  const answer = await server(dir, label.replaceAll("/", "-"));
  await run(process.env.NODE ?? "node", [resolve(import.meta.dirname, "build-porffor-plugin-so.mjs"), join(dir, entry), library],
    { env: { ...env, PORFFOR_BUNDLE_ONLY: "0" }, timeout: 120_000 });
  const plugin = start(library);
  let out: any;
  let result: any;
  let openScreen = screenId;
  let workspaceId = "ws_test";
  let callId = 0;
  let effects: any[] = [];
  let failMethod = "";
  const settings: Record<string, unknown> = {};
  const settingsRevisions: Record<string, string> = {};

  async function step(event?: object, screen = openScreen) {
    openScreen = screen;
    effects = [];
    let answers: any[] = [];
    for (let round = 0; ; round++) {
      assert.ok(round < 10, label + " keeps asking");
      out = await plugin.draw({ event, answers, openScreen, workspaceId, settings, settingsRevisions });
      assert.ok(out.effects && !out.screens.some((page: any) => page.id === "error"), JSON.stringify(out));
      effects.push(...out.effects);
      result = out.effects.find((effect: any) => effect.kind === "answer") ?? result;
      answers = [];
      for (const { kind, call, method, input } of out.effects) {
        if (kind !== "rpc") continue;
        if (failMethod && method === failMethod) {
          failMethod = "";
          answers.push({ call, error: "Feed unavailable" });
        } else {
          try {
            const output = await answer(method, input) as { values?: unknown; revision?: string };
            const setting = /^settings\.([^.]+)\.(read|write)$/.exec(method);
            if (setting && output.revision && output.values) {
              settings[setting[1]] = output.values;
              settingsRevisions[setting[1]] = output.revision;
            }
            answers.push({ call, output });
          } catch (error) {
            answers.push({ call, error: error instanceof Error ? error.message : String(error) });
          }
        }
      }
      if (answers.length === 0) return;
      event = undefined;
    }
  }

  const tree = () => out.screens.find((page: any) => page.id === openScreen)?.tree;
  const shows = (label: string) => !!find(tree(), (node) => node.kind === "text" && node.text === label);
  const press = async (caption: string) => {
    const button = find(tree(), (node) => node.actionId && JSON.stringify(node).includes(JSON.stringify(caption)));
    assert.ok(button && !button.disabled, label + " has an enabled control " + caption + ": " + JSON.stringify(tree()));
    await step({ kind: "press", id: button.actionId, gen: out.gen });
  };
  const type = async (index: number, value: string) => {
    const fields: any[] = [];
    find(tree(), (node) => { if (node.kind === "input") fields.push(node); return false; });
    assert.ok(fields[index], label + " has input " + index + ": " + JSON.stringify(tree()));
    await step({ kind: "input", id: fields[index].inputId, value, gen: out.gen });
  };
  const send = async (event: object) => {
    const call = ++callId;
    result = undefined;
    await step({ ...event, call });
    assert.equal(result?.call, call, label + " answers the Manager call");
    return result;
  };
  const describe = async () => {
    const response = await send({ kind: "describe" });
    assert.equal(response.error, undefined);
    return Object.fromEntries(response.output.actions.map((action: any) => [action.id, action.effect]));
  };
  const act = async (id: string, input: object) => {
    const response = await send({ kind: "act", id, input });
    assert.equal(response.error, undefined);
    return response.output;
  };
  const refuses = async (id: string, input: object, message: RegExp) => {
    const response = await send({ kind: "act", id, input });
    assert.match(response.error, message);
  };

  try {
    await scenario({
      step, shows, press, type, describe, act, refuses, rpc: answer, out: () => out, effects: () => effects,
      workspace: async (id) => { workspaceId = id; await step(); },
      failNext: (method) => { failMethod = method; },
    });
    console.log("ok: " + label);
  } finally {
    plugin.stop();
  }
}

interface Session {
  step(event?: object, screen?: string): Promise<void>;
  shows(text: string): boolean;
  press(label: string): Promise<void>;
  type(index: number, value: string): Promise<void>;
  describe(): Promise<Record<string, string>>;
  act(id: string, input: object): Promise<any>;
  refuses(id: string, input: object, message: RegExp): Promise<void>;
  rpc(method: string, input: object): Promise<unknown>;
  out(): any;
  effects(): any[];
  workspace(id: string): Promise<void>;
  failNext(method: string): void;
}

const notes = (name: string, entry: string) => exercise(name, entry, "notes", async ({
  step, shows, press, type, describe, act, out,
}) => {
  await step();
  const page = () => out().screens.find((screen: any) => screen.id === "notes");
  assert.match(page().title, /Notes$/);
  assert.match(JSON.stringify(out().composerItems), /Notes/);
  await type(0, "Buy milk");
  await press("Add");
  assert.ok(shows("Buy milk"), "the page shows the added note");

  const effects = await describe();
  assert.equal(effects["notes.list"], "read");
  assert.equal(effects["notes.add"], "change");
  assert.equal(effects["notes.clear"], "change");
  assert.deepEqual(await act("notes.add", { text: "Call Ada" }), { notes: ["Buy milk", "Call Ada"] });
  assert.deepEqual(await act("notes.list", {}), { notes: ["Buy milk", "Call Ada"] });
  await press("Clear");
  assert.ok(!shows("Buy milk"), "the page is empty again");
  assert.deepEqual(await act("notes.list", {}), { notes: [] });

  if (name === "dsh-notes") {
    const id = "dsh-notes#settings";
    await step(undefined, id);
    const settings = () => out().screens.find((screen: any) => screen.id === id);
    const more = find(settings().tree, (node) => node.actionId);
    await step({ kind: "press", id: more.actionId, gen: out().gen }, id);
    assert.match(JSON.stringify(settings().tree), /Keep at most 20 notes/);
    assert.deepEqual(await act("settings.dsh-notes.read", {}), { limit: 20 });
  }
});

const checklist = () => exercise("workspace-checklist", "index.hexu.tsx", "checklist", async (client) => {
  await client.step();
  assert.ok(client.shows("No items yet. Add the first step above."));
  await client.type(0, "Review patch");
  await client.press("Add");
  assert.ok(client.shows("0 of 1 done"));
  await client.press("Review patch");
  assert.ok(client.shows("1 of 1 done"));
  assert.deepEqual(await client.describe(), { "checklist.add": "change", "checklist.list": "read", "checklist.toggle": "change" });
  const workspaceId = "ws_test";
  const { items } = await client.act("checklist.list", { workspaceId });
  assert.equal(items[0].done, true);
  assert.equal((await client.act("checklist.toggle", { workspaceId, id: items[0].id })).items[0].done, false);
  assert.equal((await client.act("checklist.add", { workspaceId: "ws_other", text: "Second workspace" })).items.length, 1);
  await client.refuses("checklist.toggle", { workspaceId: "ws_other", id: items[0].id }, /not found/);
  await client.workspace("ws_other");
  await client.press("Second workspace");
  await client.press("Delete");
  await client.press("Confirm delete");
  assert.ok(client.shows("No items yet. Add the first step above."));
  await client.step({ kind: "command", id: "/checklist" });
  assert.ok(client.effects().some((effect) => effect.kind === "openScreen" && effect.screenId === "checklist"));
});

const focus = () => exercise("focus-timer", "index.client.tsx", "timer", async (client) => {
  await client.step();
  assert.match(JSON.stringify(client.out().composerItems), /Focus timer/);
  assert.ok(client.shows("Ready to start"));
  await client.step(undefined, "timer-settings");
  await client.type(0, "2");
  await client.type(1, "1");
  await client.rpc("settings.focus-timer.write", { revision: "1", values: { focusMinutes: 10, breakMinutes: 5 } });
  await client.press("Save");
  assert.ok(client.shows("Settings changed on another client."));
  await client.press("Reload");
  await client.type(0, "2");
  await client.type(1, "1");
  await client.press("Save");
  await client.step(undefined, "timer");
  await client.press("Start focus");
  assert.ok(client.shows("Focus 2:00"));
  assert.ok(client.effects().some((effect) => effect.kind === "toast" && effect.message === "Focus started"));
  assert.deepEqual(await client.describe(), { "timer.start": "change", "timer.status": "read", "timer.stop": "change" });
  assert.equal((await client.act("timer.status", {})).state, "running");
  await client.refuses("timer.start", {}, /Stop the current timer/);
  await client.press("Stop timer");
  assert.ok(client.shows("Ready to start"));
  assert.equal((await client.act("timer.start", { phase: "break" })).remainingSeconds, 60);
  assert.deepEqual(await client.act("timer.stop", {}), { phase: null, state: "idle", remainingSeconds: 0 });
});

const builds = () => exercise("build-monitor", "index.hexu.tsx", "builds", async (client) => {
  client.failNext("builds.refresh");
  await client.step();
  assert.ok(client.shows("Feed unavailable"));
  await client.press("Refresh");
  await client.press("Running");
  assert.ok(client.shows("No builds match this filter."));
  await client.press("Failed");
  await client.press("Show log");
  assert.ok(client.shows("Test service unavailable"));
  assert.deepEqual(await client.describe(), { "builds.retry": "change", "builds.status": "read" });
  const { builds } = await client.act("builds.status", {});
  assert.equal(builds[0].state, "failed");
  await client.refuses("builds.retry", { id: "lint-1" }, /current failed build/);
  assert.equal((await client.act("builds.retry", { id: builds[0].id })).builds[0].state, "running");
  await client.press("Running");
  await new Promise((resolve) => setTimeout(resolve, 3100));
  await client.step();
  assert.ok(client.shows("Unit tests · attempt 2"));
  await client.press("Show log");
  assert.ok(client.shows("Running unit tests"));
});

const snippets = () => exercise("snippet-vault", "paseo-plugin.json", "", async (client) => {
  await client.step();
  assert.deepEqual(client.out().screens, []);
  assert.deepEqual(client.out().composerItems, []);
  assert.deepEqual(await client.describe(), { "snippets.list": "read", "snippets.save": "change" });
  assert.deepEqual(await client.act("snippets.list", {}), { snippets: [] });
  await client.refuses("snippets.save", { name: "../escape", text: "unsafe name" }, /Invalid/);
  assert.deepEqual(await client.act("snippets.save", { name: "hello", text: "hello world" }), { name: "hello", characters: 11 });
  assert.deepEqual(await client.act("snippets.list", {}), { snippets: [{ name: "hello", characters: 11 }] });
  assert.deepEqual(await client.rpc("snippets.get", { name: "hello" }), { text: "hello world" });
  await client.refuses("snippets.get", { name: "hello" }, /no action/);
});

const bookmarks = (entry: string) => exercise("dual-client-bookmarks", entry, "bookmarks", async (client) => {
  await client.step();
  assert.ok(client.shows("No bookmarks yet."));
  await client.type(0, "Guide");
  await client.type(1, "file:///etc/passwd");
  await client.press("Add bookmark");
  assert.ok(client.shows("Use an HTTP or HTTPS URL without credentials."), JSON.stringify(client.out().screens));
  await client.type(1, "https://example.com/guide");
  await client.press("Add bookmark");
  assert.ok(client.shows("Guide"));
  await client.press("Open link");
  const effectKind = entry === "index.hexu.tsx" ? "openBrowser" : "openUrl";
  assert.ok(client.effects().some((effect) => effect.kind === effectKind && effect.url === "https://example.com/guide"));
  assert.deepEqual(await client.describe(), { "bookmarks.add": "change", "bookmarks.list": "read", "bookmarks.remove": "change" });
  const { bookmarks } = await client.act("bookmarks.list", {});
  await client.refuses("bookmarks.add", { title: "Duplicate", url: bookmarks[0].url }, /already bookmarked/);
  assert.deepEqual(await client.act("bookmarks.remove", { id: bookmarks[0].id }), { bookmarks: [] });
  await client.press("Refresh");
  assert.ok(client.shows("No bookmarks yet."));
});

const external = () => exercise("external-repo-starter/hexu-plugin", "index.hexu.tsx", "tool", async (client) => {
  await client.step();
  assert.ok(client.shows("Git on this daemon"));
  assert.deepEqual(await client.describe(), { "tool.refresh": "read", "tool.status": "read" });
  const current = await client.act("tool.status", {});
  assert.equal(current.available, true);
  assert.match(current.version, /^\d+\.\d+/);
  await client.press("Check again");
  assert.deepEqual(await client.act("tool.refresh", {}), current);
  await assert.rejects(client.rpc("tool.refresh", { command: "other-command" }), /Unrecognized/);
});

try {
  const cases = [
    { name: "hexu-ui-notes", run: () => notes("hexu-ui-notes", "index.hexu.tsx") },
    { name: "paseo-notes", run: () => notes("paseo-notes", "index.client.tsx") },
    { name: "dsh-notes", run: () => notes("dsh-notes", "lib/client.js") },
    { name: "workspace-checklist", run: checklist },
    { name: "focus-timer", run: focus },
    { name: "build-monitor", run: builds },
    { name: "snippet-vault", run: snippets },
    { name: "dual-client-bookmarks", run: () => bookmarks("index.hexu.tsx") },
    { name: "dual-client-bookmarks", run: () => bookmarks("index.client.tsx") },
    { name: "external-repo-starter", run: external },
  ];
  const example = process.argv[3];
  const checks = example ? cases.filter((check) => check.name === example) : cases;
  assert.ok(checks.length, "Unknown plugin example: " + example);
  // Limit concurrent compiler processes while still running the entire gallery on failure.
  let failed = 0;
  for (let i = 0; i < checks.length; i += 3) {
    const results = await Promise.allSettled(checks.slice(i, i + 3).map((check) => check.run()));
    for (const result of results) {
      if (result.status === "rejected") {
        failed++;
        console.error(result.reason);
      }
    }
  }
  console.log(`Plugin gallery: ${checks.length - failed} passed, ${failed} failed`);
  assert.equal(failed, 0);
} finally {
  rmSync(work, { recursive: true, force: true });
}
