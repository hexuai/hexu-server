// Property reads through inline caches, on every kind of receiver, while prototypes change.

{
  const rd = (a, n) => { let s = 0; for (let i = 0; i < n; i++) s += a[i]; return s; };
  const rounds = 20;
  const arrays = [Uint8Array, Uint8ClampedArray, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array, Float32Array, Float64Array, Float16Array].map((C) => { const a = new C(1000); for (let i = 0; i < 1000; i++) a[i] = i * -37.5; return a; });
  let t = 0;
  for (let r = 0; r < rounds; r++) for (const a of arrays) t += rd(a, 1000);
  console.log(t);
  const get = (a, k) => { let o; for (let i = 0; i < 1; i++) o = a[k]; return o; };
  for (const a of [...arrays, new BigInt64Array(3).fill(-5n)]) console.log([0, 1, 2, 999, 1000, -1, 1.5, NaN, -0, "2", "x", 4294967296].map((k) => String(get(a, k))).join());
  const nan = new Float64Array([NaN, Infinity, -0]); console.log(get(nan, 0), get(nan, 1), Object.is(get(nan, 2), -0));
  const ab = new ArrayBuffer(8, { maxByteLength: 16 }), view = new Uint16Array(ab), fixed = new Uint16Array(ab, 4, 2), odd = new Uint16Array(new Uint16Array([1, 2, 3, 4]).buffer, 2);
  view[3] = 77; console.log(get(view, 3), get(view, 4), get(fixed, 1), get(odd, 0), get(odd, 2), get(odd, 3));
  ab.resize(16); console.log(get(view, 7), get(view, 8)); ab.resize(4); console.log(get(view, 1), get(view, 2), get(fixed, 0));
}

{
  const show = (f) => { try { const v = f(); return typeof v === "function" ? `fn ${v.name}` : String(v); } catch (e) { return e.name; } };
  class A { #p = 1; get g() { return this.v * 2; } constructor(v) { this.v = v; } m() { return this?.v; } static s = 5; q(o) { return o?.#p; } }
  const objects = [undefined, null, {}, { a: 1 }, { a: { b: 2 } }, { a: { b: { c: 3 } } }, { a: null }, { get a() { return { b: "got" }; } }, Object.create({ a: { b: "in" } }), Object.create(null), [1, 2], "str", 5, true, Symbol("s"), () => 1, new Map([[1, 2]]), new Uint8Array(2), new A(4), A, /x/g, new Error("m"), new Proxy({}, { get: (t, k) => k === "a" ? { b: "px" } : undefined })];
  const reads = [(o) => o?.a, (o) => o?.a?.b, (o) => o?.a.b, (o) => (o?.a).b, (o) => o?.["a"], (o) => o?.a?.b?.c, (o) => o?.length, (o) => o?.v, (o) => o?.g, (o) => o?.m, (o) => o?.m?.(), (o) => o?.nope?.x.y.z(), (o) => o?.name, (o) => o?.size, (o) => o?.message, (o) => o?.lastIndex, (o) => o?.toString?.().length > 0, (o) => o?.s, (o) => o?.__proto__ === null, (o) => o?.constructor?.name, (o) => o?.[0], (o) => o?.NaN, (o) => o?.Infinity, (o) => delete o?.zz, (o) => typeof o?.a, (o) => o?.a ?? "dflt"];
  for (let k = 0; k < 3; k++) for (const [i, r] of reads.entries()) console.log(k, i, objects.map((o) => show(() => r(o))).join(" "));
  let calls = 0; const once = () => { calls++; return null; }; console.log(once()?.a.b.c[calls++], calls, show(() => new A(1).q(new A(2))), show(() => new A(1).q(undefined)), show(() => new A(1).q({})));
  const known = () => { const m = new Map([[1, 2]]), s = new Set([1]), f = function named(a, b) {}, p = Promise.resolve(), u = new Uint8Array(4), a = [1, 2, 3], d = new Date(5), r = /a/gi, t = "text", n = 5; const o = [];
    for (let i = 0; i < 3; i++) { if (i === 2) { Map.prototype.extra = "mx"; Function.prototype.extra = "fx"; Number.prototype.extra = "nx"; String.prototype.extra = "sx"; f.own = 1; a.own = 2; }
      o.push([m.size, m.extra, s.size, s.extra, f.name, f.length, f.extra, f.own, typeof p.then, p.extra, u.length, u.byteLength, u.extra, a.length, a.own, a.extra, typeof d.getTime, d.extra, r.flags, r.lastIndex, r.source, r.extra, t.length, t.extra, n.extra, Map.name, Uint8Array.BYTES_PER_ELEMENT, Buffer.poolSize, Array.isArray.name].map(String).join(",")); }
    return o.join("\n"); }; console.log(known());
}

{
  const read = (o) => { try { return o.probe; } catch (e) { return e.name; } };
  const other = (o) => { let r; for (let i = 0; i < 2; i++) r = o.probe; return r; };
  const own = (o) => o.tag;
  class Buf extends Uint8Array { get twice() { return this.length * 2; } }
  class List extends Array {}
  class Err extends Error { get probe2() { return this.message + "!"; } }
  class Dict extends Map {}
  const make = () => ({
    array: [1, 2], list: List.from([1]), u8: new Uint8Array(3), buf: new Buf(4), u16: new Uint16Array(2), f64: new Float64Array(1), map: new Map([[1, 2]]), dict: new Dict(), set: new Set([1]),
    weak: new WeakMap(), promise: Promise.resolve(1), date: new Date(0), regexp: /a/g, error: new Error("m"), type: new TypeError("t"), err: new Err("x"), str: "abc", wide: "a€", num: 5, bool: true,
    buffer: new ArrayBuffer(8), view: new DataView(new ArrayBuffer(8)), fn: () => 1, cls: Buf, obj: {}, nul: Object.create(null), strobj: new String("s"), numobj: new Number(1), sym: Symbol("q"), big: 3n, iter: [1][Symbol.iterator](), gen: (function* () {})(),
  });
  const values = make();
  const sweep = (label) => { const out = []; for (let k = 0; k < 3; k++) for (const n in values) out.push(k === 2 ? `${n}=${String(read(values[n]))}/${String(other(values[n]))}` : (read(values[n]), other(values[n]), "")); console.log(label, out.filter(Boolean).join(" ")); };
  sweep("none");
  Object.prototype.probe = "object"; sweep("object proto");
  Array.prototype.probe = "array"; sweep("array proto");
  Uint8Array.prototype.probe = "u8"; sweep("u8 proto");
  Object.getPrototypeOf(Uint8Array.prototype).probe = "typed"; sweep("typed proto");
  Buf.prototype.probe = "buf"; sweep("buf proto");
  Map.prototype.probe = "map"; Set.prototype.probe = "set"; sweep("collections");
  String.prototype.probe = "string"; Number.prototype.probe = 7; Boolean.prototype.probe = false; Function.prototype.probe = "function"; sweep("primitives");
  Object.defineProperty(String.prototype, "probe", { configurable: true, get() { "use strict"; return typeof this + this.length; } }); sweep("getter");
  Object.defineProperty(Array.prototype, "probe", { configurable: true, get() { return this.length; } }); sweep("array getter");
  Error.prototype.probe = "error"; TypeError.prototype.probe = "type"; sweep("errors");
  delete Array.prototype.probe; delete String.prototype.probe; delete Buf.prototype.probe; delete Uint8Array.prototype.probe; sweep("deleted");
  Array.prototype.probe = undefined; sweep("undefined value");
  values.array.probe = "own"; values.u8.probe = "own"; values.map.probe = 9; values.regexp.probe = 1; values.error.probe = 2; values.fn.probe = 3; sweep("own");
  delete values.array.probe; Object.setPrototypeOf(values.map, Set.prototype); Object.setPrototypeOf(values.set, null); Object.setPrototypeOf(values.u16, { probe: "custom" }); sweep("set proto");
  Object.setPrototypeOf(values.u16, Object.create({ probe: "deeper" })); sweep("deeper");
  Object.setPrototypeOf(List.prototype, { probe: "relinked" }); sweep("relinked");
  delete Object.prototype.probe; sweep("object deleted");
  Object.defineProperty(values.array, "probe", { get: () => "own getter", configurable: true }); sweep("own getter");
  for (let i = 0; i < 40; i++) values.dict["k" + i] = i; for (let i = 0; i < 40; i++) delete values.dict["k" + i]; values.dict.probe = "dictionary"; sweep("dictionary");
  for (let r = 0; r < 3; r++) for (const n in values) if (values[n] !== null && n !== "nul") values[n] = make()[n]; sweep("fresh");
  const len = (o) => o.length, size = (o) => o.size, li = (o) => o.lastIndex, zero = (o) => o["0"], msg = (o) => o.message, nan = (o) => o.NaN, inf = (o) => o.Infinity, proto = (o) => o.__proto__ === Object.getPrototypeOf(Object(o)), ctor = (o) => o.constructor?.name, name = (o) => o.name;
  delete values.big; // its constructor's name differs
  for (const [n, f] of Object.entries({ len, size, li, zero, msg, nan, inf, proto, ctor, name })) for (let k = 0; k < 2; k++) console.log(n, Object.keys(values).map((key) => { try { return `${key}=${String(f(values[key]))}`; } catch (e) { return `${key}!${e.name}`; } }).join(" "));
  const re = /b/g; re.exec("abab"); console.log(li(re), li(/z/)); re.extra = 1; re.lastIndex = 7; console.log(li(re), li(re)); Object.defineProperty(re, "lastIndex", { writable: false }); console.log(li(re));
  const grow = [1]; for (let i = 0; i < 5; i++) { console.log(len(grow), zero(grow)); grow.push(i); grow[0] = i; }
  Array.prototype[7] = "hole"; console.log([1][7]); delete Array.prototype[7];
  console.log(own([]), own(Object.assign([], { tag: 1 })), own(Object.assign([], { tag: 2 })), own(Object.assign(new Map(), { tag: 3 })), own({ tag: 4 }), own(Object.assign(() => {}, { tag: 5 })), own(""), own(Object.assign(new Uint8Array(1), { tag: 6 })));
  console.log(new Buf(6).twice, new Err("e").probe2, new Buf(3).subarray(1).twice);
  console.log(read(undefined), read(null), read(new Proxy([], { get: (t, k) => k })), read(new Proxy({}, {})));
  const temps = []; for (let i = 0; i < 20000; i++) { const b = i % 3 ? new Buf(i % 5) : Object.setPrototypeOf(new Uint8Array(2), { twice: i }); if (i % 2000 === 0) temps.push(b.twice); else b.twice; } console.log(temps.join());
}
