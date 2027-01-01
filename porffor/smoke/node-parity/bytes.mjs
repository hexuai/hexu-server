// Buffer, typed array fill, UTF-8, base64, UUID and structuredClone results.
import crypto from "node:crypto";
import { attempt, generator, hash } from "./helpers.mjs";

const { rnd, pick } = generator(12345);

{
  const h = hash();
  for (let len = 0; len < 200; len++) {
    const b = Buffer.alloc(len);
    for (let i = 0; i < len; i++) b[i] = rnd(256);
    for (const enc of ["base64", "base64url"]) {
      const t = b.toString(enc);
      h.add(t);
      if (Buffer.compare(Buffer.from(t, enc), b) !== 0) console.log("roundtrip", enc, len);
      h.add(b.toString(enc, len >> 2, len - (len >> 3)));
      h.add(b.subarray(len >> 1).toString(enc));
    }
  }
  const chars = ["A", "z", "0", "+", "/", "-", "_", "=", " ", "\n", "%", "\u00e9", "b", "C", "9"];
  for (let i = 0; i < 20000; i++) {
    let s = "";
    const n = rnd(24);
    for (let k = 0; k < n; k++) s += rnd(3) ? String.fromCharCode(97 + rnd(26)) : pick(chars);
    h.add(Buffer.from(s, "base64").toString("hex"));
    h.add(Buffer.from(s, "base64url").length);
    const t = Buffer.alloc(9);
    h.add(t.write(s, 1, "base64")); h.add(t.toString("hex"));
  }
  console.log("base64", h.get());
}

{
  const h = hash();
  for (let i = 0; i < 20000; i++) {
    const a = Buffer.alloc(rnd(12), 7), b = Buffer.alloc(rnd(12), 7);
    if (a.length && rnd(2)) a[rnd(a.length)] = rnd(256);
    if (b.length && rnd(2)) b[rnd(b.length)] = rnd(256);
    h.add(Buffer.compare(a, b)); h.add(a.equals(b)); h.add(a.subarray(a.length >> 1).compare(b.subarray(b.length >> 1)));
    if (a.length > 3 && b.length > 3) h.add(a.compare(b, 1, b.length - 1, 2, a.length));
  }
  h.add(Buffer.from([1, 2]).equals(new Uint8Array([1, 2])));
  h.add(Buffer.from([1, 2]).equals(new Uint8Array(new Uint8Array([9, 1, 2]).buffer, 1)));
  console.log("compare", h.get());
}

{
  const seen = new Set(); let bad = 0;
  const re = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  for (let i = 0; i < 1000; i++) { const u = crypto.randomUUID(); if (!re.test(u)) bad++; seen.add(u); }
  console.log("uuid", seen.size, bad);
}

{
  class P { constructor() { this.a = 1; } }
  const sym = Symbol("s"), cyc = { a: 1, self: null }; cyc.self = cyc;
  const shared = { q: 1 }; const holes = [1, , 3]; const extra = [1, 2]; extra.foo = "x";
  const holeExtra = [1, , 3]; holeExtra.foo = 1; const proto = JSON.parse('{"__proto__":{"x":1},"b":2}');
  const getter = { get g() { return 5; } }; const nul = Object.create(null); nul.z = 1;
  const show = (v) => { try { const c = structuredClone(v); return JSON.stringify(c) + "|" + Object.keys(Object(c)).join() + "|" + (Object.getPrototypeOf(Object(c)) === Object.prototype) + Array.isArray(c) + (Array.isArray(c) ? c.length + String(1 in c) : ""); } catch (e) { return e.name; } };
  for (const v of [1, null, undefined, "x", {}, [], [1, [2, { b: 3 }]], { 2: 1, 1: 2, a: undefined }, new P(), holes, extra, holeExtra, proto, getter, nul, [() => 1], { f: () => 1 }, { s: sym }, { [sym]: 1, a: 1 }, new Date(5), { d: new Date(5), m: new Map([[1, 2]]) }, Object.assign([], { "5": 1 }), new Array(3), Object.freeze({ a: [1] }), { [Symbol.toStringTag]: "T", a: 1 }, [undefined, null, NaN], { e: new RangeError("boom") }]) console.log("clone", show(v));
  const c = structuredClone(cyc); console.log("clone cyc", c.self === c, c !== cyc);
  const d = structuredClone([shared, shared, { shared }]); console.log("clone shared", d[0] === d[1], d[2].shared === d[0], d[0] !== shared);
  const own = Object.getOwnPropertyDescriptor(structuredClone(Object.freeze({ a: 1 })), "a"); console.log("clone desc", JSON.stringify(own));
}

{
  const h = hash(); const d = new TextDecoder(), e = new TextEncoder(); const parts = ["a", "hello world, this is ascii text of some length ", "\u00e9", "\u4e2d\u6587", "\ud83d\ude00", "\ud800", "\n", "\u0000", "\u007f", "\u0080"];
  for (let i = 0; i < 6000; i++) {
    let s = ""; for (let k = rnd(8); k > 0; k--) s += pick(parts);
    const b = Buffer.from(s); h.add(b.toString("hex")); h.add(b.toString()); h.add(d.decode(b)); h.add(e.encode(s).length); h.add(Buffer.byteLength(s));
    if (b.length) { const c = Buffer.from(b); for (let k = rnd(3); k > 0; k--) c[rnd(c.length)] = rnd(256); h.add(c.toString()); h.add(c.toString("utf8", rnd(c.length), rnd(c.length + 1))); }
  }
  console.log("utf8", h.get());
}

{
  const h = hash();
  for (const T of [Uint8Array, Int8Array, Uint8ClampedArray, Uint16Array, Int32Array, Float32Array, Float64Array, BigInt64Array]) for (let i = 0; i < 400; i++) {
    const big = T === BigInt64Array, a = new T(rnd(20)), v = big ? BigInt(rnd(500) - 200) : pick([0, 1, 255, 256, -1, 300, 1.7, NaN, "7", Infinity]);
    const r = a.fill(v, pick([undefined, 0, 3, -4, 50]), pick([undefined, 10, -2, 0, 99])); h.add(r === a); h.add(a.join());
    const sub = new T(new T(12).buffer, big ? 16 : 8, 1); sub.fill(big ? 3n : 9); h.add(new T(sub.buffer).join());
  }
  h.add(attempt(() => new Uint8Array(3).fill(1n))); h.add(Buffer.alloc(9, "ab").toString()); h.add(Buffer.alloc(9, 65).toString());
  console.log("fill", h.get());
}

{
  const strings = ["", "a", "abc", "café ÿ", "€uro", "x\u{1f600}y", "\ud800", "a\udc00b", "abcdefghijklmnop€", "ÿ".repeat(9), "616263zz", "YWJj", "0123456789abcdef"];
  const encodings = [undefined, "utf8", "UTF-8", "latin1", "LATIN1", "binary", "ascii", "utf16le", "ucs2", "UCS-2", "hex", "HEX", "base64", "base64url"];
  const show = (f) => { try { const v = f(); return Buffer.isBuffer(v) ? v.toString("hex") : JSON.stringify(v); } catch (e) { return `${e.name} ${e.code}`; } };
  for (const s of strings) for (const e of encodings) {
    // Node 24 and Node 26 disagree on non-Latin1 code units in base64/base64url.
    if ((e === "base64" || e === "base64url") && /[^\x00-\xff]/.test(s)) continue;
    const out = [];
    for (const [o, l] of [[0], [1], [3, 4], [2, 5], [0, 0], [7, 1], [8], [9], [-1], [1, 100], [1.5]]) {
      const b = Buffer.alloc(8, 0xaa);
      out.push(show(() => (l === undefined ? b.write(s, o, e) : b.write(s, o, l, e))), b.toString("hex"));
    }
    const all = Buffer.from(s, e);
    out.push(all.toString("hex"), show(() => all.toString(e)), show(() => all.toString(e, 1, 3)), show(() => all.toString(e, -4, 1.7)), show(() => all.toString(e, 2)), show(() => all.toString(e, 5, 2)));
    console.log(JSON.stringify(s), e, out.join(" "));
  }
  for (const m of ["utf8Write", "latin1Write", "ucs2Write", "hexWrite", "asciiWrite"]) { const b = Buffer.alloc(8, 0xaa); console.log(m, show(() => b[m]("616233", 1, 4)), b.toString("hex"), show(() => b[m]("6162", 9))); }
  for (const e of ["nope", "constructor", "toString", "", null]) console.log(e, show(() => Buffer.from("ab").toString(e)), show(() => Buffer.alloc(4).write("ab", 0, e)), Buffer.isEncoding(e));
  const base = Buffer.from("0123456789");
  for (const a of [[], [2], [-3], [2, 5], [5, 2], [2, -2], [20], [NaN, 3], ["2", "4"], [1.9, 4.9], [undefined, 3], [null, null]]) console.log(show(() => base.subarray(...a)), show(() => base.slice(...a).toString()), base.subarray(...a).byteOffset - base.byteOffset);
  const part = base.subarray(2, 6); part[0] = 65; console.log(base.toString(), part.constructor === Buffer, part instanceof Uint8Array, Object.getPrototypeOf(part) === Buffer.prototype);
  const extra = base.subarray(1, 4); extra.note = 5; console.log(extra.note, base.subarray(1, 4).note, Object.keys(extra).join());
}

{
  const hex = (b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("hex");
  const src = Buffer.from("00112233445566778899", "hex");
  const run = (f) => { try { return f(); } catch (e) { return `${e.name} ${e.code}`; } };
  for (const args of [[], [2], [2, 3], [2, 3, 5], [9, 0], [0, 10], [0, 11], [-1], [0, -1], [0, 5, 3], [0, 0, -2], [1.7, 2.9, 5.5], ["1", "2"], [NaN, NaN], [0, 0, 99]]) {
    const big = Buffer.alloc(12, 0xee), small = Buffer.alloc(4, 0xee), wide = new Uint16Array(3), self = Buffer.from(src), view = new DataView(new ArrayBuffer(6), 1, 4);
    console.log(JSON.stringify(args), [big, small, wide, self, view].map((t) => `${run(() => src.copy(t, ...args))}:${hex(t)}`).join(" "), run(() => self.copy(self, ...args)), hex(self), run(() => self.subarray(2, 8).copy(self.subarray(1), ...args)), hex(self));
  }
  console.log(Buffer.concat([src, src.subarray(3, 5), new Uint8Array([1])]).toString("hex"), Buffer.concat([src, src], 12).toString("hex"), Buffer.concat([], 3).toString("hex"), Buffer.concat([src], 14).toString("hex"));
}
