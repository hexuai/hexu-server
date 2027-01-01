// CPU time of runtime primitives, built natively or run by Node, for porffor-primitive-sweep.py.
//   porffor-primitives [names|""] [max items] [budget ms per case]    one JSON line per case and power of ten
//   porffor-primitives <name> <items> <budget> <repetitions>         fixed work, to count instructions from outside
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { performance } from "node:perf_hooks";

const only = process.argv[2] || "";
const maxN = Number(process.argv[3] || 100000);
const budgetMs = Number(process.argv[4] || 2000);
// fixed repetitions at maxN only for external instruction counting
const fixedReps = process.argv[5] === undefined ? -1 : Number(process.argv[5]);
const SAMPLES = 5, sampleMs = 8;
let sink = 0;
const cpu = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };

const scratch = path.join(os.homedir(), ".cache", "porffor-primitives-" + process.pid);
const word = (i) => "item-" + ((i * 7919) % 100003);
const cases = {
  array_push: (n) => () => { const a = []; for (let i = 0; i < n; i++) a.push(i); return a.length; },
  array_shift: (n) => () => { const a = []; for (let i = 0; i < n; i++) a.push(i); let s = 0; while (a.length) s += a.shift(); return s; },
  array_unshift: (n) => () => { const a = []; for (let i = 0; i < n; i++) a.unshift(i); return a.length; },
  array_splice: (n) => () => { const a = []; for (let i = 0; i < n; i++) a.push(i); for (let i = 0; i < 100 && a.length > 2; i++) a.splice(1, 1); return a.length; },
  array_sort_num: (n) => { const a = Array.from({ length: n }, (_, i) => (i * 7919) % 100003); return () => a.slice().sort((x, y) => x - y)[0]; },
  array_sort_str: (n) => { const a = Array.from({ length: n }, (_, i) => word(i)); return () => a.slice().sort()[0].length; },
  array_sort_locale: (n) => { const a = Array.from({ length: n }, (_, i) => word(i)); return () => a.slice().sort((x, y) => x.localeCompare(y))[0].length; },
  array_map_filter: (n) => { const a = Array.from({ length: n }, (_, i) => i); return () => a.map((x) => x + 1).filter((x) => x & 1).reduce((x, y) => x + y, 0); },
  array_spread: (n) => { const a = Array.from({ length: n }, (_, i) => i); return () => [...a, ...a].length; },
  array_concat: (n) => { const a = Array.from({ length: n }, (_, i) => i); return () => a.concat(a).length; },
  array_includes: (n) => { const a = Array.from({ length: n }, (_, i) => i); return () => (a.includes(-1) ? 1 : 0) + a.indexOf(-1); },
  array_join: (n) => { const a = Array.from({ length: n }, (_, i) => word(i)); return () => a.join("\n").length; },
  map_set_get: (n) => () => { const m = new Map(); for (let i = 0; i < n; i++) m.set(word(i), i); let s = 0; for (let i = 0; i < n; i++) s += m.get(word(i)); return s; },
  map_int: (n) => () => { const m = new Map(); for (let i = 0; i < n; i++) m.set(i, i); let s = 0; for (let i = 0; i < n; i++) s += m.get(i); return s; },
  map_delete_fifo: (n) => () => { const m = new Map(); for (let i = 0; i < n; i++) m.set(i, i); let s = 0; for (let i = 0; i < n; i++) { const k = m.keys().next().value; s += k; m.delete(k); } return s; },
  map_iterate: (n) => { const m = new Map(); for (let i = 0; i < n; i++) m.set(i, i); return () => { let s = 0; for (const [k, v] of m) s += k + v; return s; }; },
  set_add_has: (n) => () => { const m = new Set(); for (let i = 0; i < n; i++) m.add(word(i)); let s = 0; for (let i = 0; i < n; i++) s += m.has(word(i)) ? 1 : 0; return s; },
  set_object_keys: (n) => { const o = Array.from({ length: n }, (_, i) => ({ i })); return () => { const m = new Set(o); let s = 0; for (const x of o) s += m.has(x) ? 1 : 0; return s; }; },
  weakmap: (n) => { const o = Array.from({ length: n }, (_, i) => ({ i })); return () => { const m = new WeakMap(); for (const x of o) m.set(x, 1); let s = 0; for (const x of o) s += m.get(x); return s; }; },
  object_dict: (n) => () => { const o = {}; for (let i = 0; i < n; i++) o[word(i)] = i; let s = 0; for (let i = 0; i < n; i++) s += o[word(i)]; return s; },
  object_keys: (n) => { const o = {}; for (let i = 0; i < n; i++) o["k" + i] = i; return () => Object.keys(o).length + Object.entries(o).length; },
  object_delete: (n) => () => { const o = {}; for (let i = 0; i < n; i++) o["k" + i] = i; for (let i = 0; i < n; i++) delete o["k" + i]; return Object.keys(o).length; },
  object_spread: (n) => { const o = { a: 1, b: "x", c: null, d: [1], e: true, f: 2, g: 3, h: 4 }; return () => { let s = 0; for (let i = 0; i < n; i++) s += { ...o, a: i }.a; return s; }; },
  string_concat: (n) => () => { let s = ""; for (let i = 0; i < n; i++) s += "abc"; return s.length + s.charCodeAt(n); },
  string_split: (n) => { const t = Array.from({ length: n }, (_, i) => word(i)).join("\n"); return () => t.split("\n").length; },
  string_slice_scan: (n) => { const t = Array.from({ length: n }, (_, i) => word(i)).join("\n"); return () => { let at = 0, c = 0; for (;;) { const e = t.indexOf("\n", at); if (e < 0) break; c += t.slice(at, e).length; at = e + 1; } return c; }; },
  string_replaceall: (n) => { const t = "a/b".repeat(n); return () => t.replaceAll("/", "\\").length; },
  string_charcode: (n) => { const t = "abcdef".repeat(n); return () => { let h = 0; for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0; return h; }; },
  string_forof: (n) => { const t = "abc\u{1F600}".repeat(n); return () => { let c = 0; for (const x of t) c += x.length; return c; }; },
  string_lower: (n) => { const t = "Hello World ".repeat(n); return () => t.toLowerCase().length; },
  string_trim_lines: (n) => { const t = Array.from({ length: n }, (_, i) => "  " + word(i) + "  "); return () => { let s = 0; for (const x of t) s += x.trim().length; return s; }; },
  regex_test: (n) => { const a = Array.from({ length: n }, (_, i) => word(i)); const r = /^item-(\d+)$/; return () => { let s = 0; for (const x of a) s += r.test(x) ? 1 : 0; return s; }; },
  regex_replace_g: (n) => { const t = "foo bar  baz ".repeat(n); return () => t.replace(/\s+/g, " ").length; },
  regex_matchall: (n) => { const t = "foo=1 bar=22 ".repeat(n); return () => { let s = 0; for (const m of t.matchAll(/(\w+)=(\d+)/g)) s += m[2].length; return s; }; },
  regex_ansi: (n) => { const t = "\u001b[31mred\u001b[0m plain ".repeat(n); return () => t.replace(/\u001b\[[0-9;]*m/g, "").length; },
  json_parse: (n) => { const t = JSON.stringify(Array.from({ length: n }, (_, i) => ({ id: word(i), n: i, ok: true, tags: ["a", "b"], nested: { x: null } }))); return () => JSON.parse(t).length; },
  json_stringify: (n) => { const v = Array.from({ length: n }, (_, i) => ({ id: word(i), n: i, ok: true, tags: ["a", "b"], nested: { x: null } })); return () => JSON.stringify(v).length; },
  json_parse_text: (n) => { const t = JSON.stringify({ d: "line of text\n\t\"quoted\" ".repeat(n) }); return () => JSON.parse(t).d.length; },
  structured_clone: (n) => { const v = Array.from({ length: n }, (_, i) => ({ id: i, s: "x" })); return () => structuredClone(v).length; },
  buffer_concat: (n) => { const a = Array.from({ length: n }, () => Buffer.alloc(100, 65)); return () => Buffer.concat(a).length; },
  buffer_utf8_decode: (n) => { const b = Buffer.from("hello wörld ".repeat(n)); return () => b.toString("utf8").length; },
  buffer_ascii_decode: (n) => { const b = Buffer.from("hello world ".repeat(n)); return () => b.toString("utf8").length; },
  buffer_utf8_encode: (n) => { const b = "hello wörld ".repeat(n); return () => Buffer.from(b).length; },
  buffer_byte_length: (n) => { const b = "hello world ".repeat(n); return () => Buffer.byteLength(b); },
  buffer_base64: (n) => { const b = Buffer.alloc(n * 12, 65); return () => Buffer.from(b.toString("base64"), "base64").length; },
  buffer_hex: (n) => { const b = Buffer.alloc(n * 12, 65); return () => b.toString("hex").length; },
  buffer_equals: (n) => { const b = Buffer.alloc(n * 12, 65), c = Buffer.alloc(n * 12, 65); return () => (b.equals(c) ? 1 : 0) + Buffer.compare(b, c); },
  text_decoder: (n) => { const b = Buffer.from("hello wörld ".repeat(n)); const d = new TextDecoder(); return () => d.decode(b).length; },
  uint8_index: (n) => { const b = new Uint8Array(n * 12); return () => { let s = 0; for (let i = 0; i < b.length; i++) s += b[i]; return s; }; },
  uint8_set: (n) => { const b = new Uint8Array(n * 12), c = new Uint8Array(n * 12 + 4); return () => { c.set(b, 4); return c.length + c.subarray(4).length; }; },
  sha256: (n) => { const b = Buffer.alloc(n * 12, 65); return () => crypto.createHash("sha256").update(b).digest("hex").length; },
  sha256_small: (n) => () => { let s = 0; for (let i = 0; i < n; i++) s += crypto.createHash("sha256").update("k" + i).digest("hex").length; return s; },
  random_uuid: (n) => () => { let s = 0; for (let i = 0; i < n; i++) s += crypto.randomUUID().length; return s; },
  gzip: (n) => { const b = Buffer.from("hello world 12345 ".repeat(n)); return () => zlib.gunzipSync(zlib.gzipSync(b)).length; },
  date_iso: (n) => () => { let s = 0; for (let i = 0; i < n; i++) s += new Date(1.7e12 + i * 1000).toISOString().length; return s; },
  date_parse: (n) => { const a = Array.from({ length: n }, (_, i) => new Date(1.7e12 + i * 1000).toISOString()); return () => { let s = 0; for (const x of a) s += Date.parse(x) % 7; return s; }; },
  number_tostring: (n) => () => { let s = 0; for (let i = 0; i < n; i++) s += String(i * 1.5).length + i.toString(36).length; return s; },
  parse_int: (n) => { const a = Array.from({ length: n }, (_, i) => String(i)); return () => { let s = 0; for (const x of a) s += parseInt(x, 10) + Number(x); return s; }; },
  template: (n) => () => { let s = 0; for (let i = 0; i < n; i++) s += `${i}:${i + 1}/x`.length; return s; },
  closure_call: (n) => { const f = (k) => (x) => x + k; const g = f(3); return () => { let s = 0; for (let i = 0; i < n; i++) s = g(s) & 0xffff; return s; }; },
  class_alloc: (n) => { class P { constructor(x) { this.x = x; this.y = 1; } get z() { return this.x + this.y; } } return () => { let s = 0; for (let i = 0; i < n; i++) s += new P(i).z; return s; }; },
  destructure_rest: (n) => () => { let s = 0; for (let i = 0; i < n; i++) { const { a, ...r } = { a: i, b: 1, c: 2 }; s += a + r.b; } return s; },
  try_throw: (n) => () => { let s = 0; for (let i = 0; i < n; i++) { try { throw new Error("x"); } catch (e) { s += e.message.length; } } return s; },
  generator: (n) => () => { function* g() { for (let i = 0; i < n; i++) yield i; } let s = 0; for (const x of g()) s += x; return s; },
  path_join: (n) => () => { let s = 0; for (let i = 0; i < n; i++) s += path.join("/a/b", "../c", "f" + i).length + path.relative("/a/b/c", "/a/d/" + i).length; return s; },
  url_parse: (n) => () => { let s = 0; for (let i = 0; i < n; i++) s += new URL("http://localhost:6767/api/x?id=" + i).searchParams.get("id").length; return s; },
  fs_read: (n) => { fs.writeFileSync(scratch, Buffer.alloc(n * 100, 65)); return () => fs.readFileSync(scratch).length; },
  fs_read_utf8: (n) => { fs.writeFileSync(scratch, Buffer.alloc(n * 100, 65)); return () => fs.readFileSync(scratch, "utf8").length; },
  fs_write: (n) => { const b = "a".repeat(n * 100); return () => { fs.writeFileSync(scratch, b); return 1; }; },
  fs_stat: (n) => () => { let s = 0; for (let i = 0; i < n; i++) s += fs.statSync("/tmp").isDirectory() ? 1 : 0; return s; },
  async_await: (n) => async () => { let s = 0; const f = async (x) => x + 1; for (let i = 0; i < n; i++) s = await f(s); return s; },
  promise_all: (n) => async () => (await Promise.all(Array.from({ length: n }, async (_, i) => i))).length,
  timers: (n) => () => { const a = []; for (let i = 0; i < n; i++) a.push(setTimeout(() => {}, 60000)); for (const t of a) clearTimeout(t); return a.length; },
  timers_lifo: (n) => () => { const a = []; for (let i = 0; i < n; i++) a.push(setTimeout(() => {}, 60000 + i)); while (a.length) clearTimeout(a.pop()); return 1; },
};

for (const name in cases) {
  if (only && !only.split(",").includes(name)) continue;
  if (fixedReps >= 0) {
    const run = cases[name](maxN);
    for (let i = 0; i < fixedReps; i++) sink += await run();
    continue;
  }
  for (let n = 1; n <= maxN; n *= 10) {
    try {
      const run = cases[name](n);
      // repeat until a sample is long enough for the CPU clock's resolution
      let reps = 1, once = 0, result;
      for (;;) {
        const start = performance.now();
        for (let i = 0; i < reps; i++) sink += result = await run();
        once = (performance.now() - start) / reps;
        if (once * reps >= sampleMs) break;
        reps = Math.min(reps * 10, Math.ceil(sampleMs * 1.2 / Math.max(once, 1e-6)));
      }
      const ms = [];
      for (let s = 0; s < SAMPLES; s++) {
        const t0 = cpu();
        for (let i = 0; i < reps; i++) sink += await run();
        ms.push((cpu() - t0) / reps);
      }
      console.log(JSON.stringify({ name, n, reps, result: String(result), rssMb: Math.round(process.memoryUsage.rss() / 1048576), ms }));
      // the next size takes about 10× as long
      if (once * 10 * (SAMPLES + 1) > budgetMs) break;
    } catch (e) { console.log(JSON.stringify({ name, n, error: String(e) })); break; }
  }
}
try { fs.unlinkSync(scratch); } catch {}
if (sink === 42.5) console.log(sink);
