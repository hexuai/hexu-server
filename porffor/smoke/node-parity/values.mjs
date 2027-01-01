// Array search, comparison, sorting, characters, collation, POSIX paths and ISO dates.
import path from "node:path";
import { attempt, generator, hash } from "./helpers.mjs";

const { rnd, pick } = generator(4242);

{
  const h = hash(); const o = {}, f = () => 1, sy = Symbol("q");
  const pool = [1, 2, NaN, -0, 0, "1", "a", "abcdefghij", "\u4e2d", null, undefined, true, false, o, f, sy, 5n, 10n ** 30n, {}, []];
  for (let i = 0; i < 6000; i++) {
    const a = Array.from({ length: rnd(9) }, () => pick(pool));
    if (rnd(3) === 0) delete a[rnd(9)]; if (rnd(5) === 0) a.length = a.length + rnd(20); if (rnd(6) === 0) a[rnd(30)] = pick(pool);
    const x = rnd(8) ? pick(pool) : pick(["ab" + "cdefghij", "\u4e2d", 10n ** 30n, "abc"]), from = pick([undefined, 0, 1, -1, -3, 100, -100, 1.5, NaN, Infinity, -Infinity]);
    h.add(a.indexOf(x, from)); h.add(a.includes(x, from)); h.add(a.indexOf(x)); h.add(a.includes(x)); h.add(a.lastIndexOf(x));
  }
  const g = [1, , 3]; Object.defineProperty(g, 1, { get() { return "got"; }, configurable: true });
  console.log("array getter", g.indexOf("got"), g.includes("got"));
  const long = []; long.length = 50; console.log("array long", long.includes(undefined), long.indexOf(undefined));
  Array.prototype[2] = "proto"; const ho = [1, 2, , 4]; console.log("array proto", ho.indexOf("proto"), ho.includes("proto"), ho.includes(4), ho.indexOf(4)); delete Array.prototype[2];
  const like = { length: 3, 0: "a", 2: "c" }; console.log("array like", Array.prototype.indexOf.call(like, "c"), Array.prototype.includes.call(like, undefined));
  console.log("array", h.get());
}

{
  const h = hash(); const pool = [1, 2, -0, 0, NaN, Infinity, "1", "a", "b", "", "10", "\u4e2d", null, undefined, true, false, 5n, 1n, new Date(5), { valueOf: () => 3 }, [2]];
  for (const a of pool) for (const b of pool) h.add([a < b, a > b, a <= b, a >= b, a == b, a != b, a === b, a !== b].join());
  console.log("compare", h.get());
}

{
  const h = hash();
  for (const s of ["abc", "a\u00e9\u4e2db", "\ud83d\ude00x\ud800", "\u00ff\u0100", ""]) { for (const c of s) { h.add(c); h.add(c.length); h.add(c.codePointAt(0)); } for (let i = -1; i <= s.length; i++) { h.add(s[i]); h.add(s.at(i)); h.add(s.charAt(i)); } h.add([...s].reverse().join("")); const o = {}; for (const c of s) o[c] = (o[c] || 0) + 1; h.add(JSON.stringify(o)); const m = new Map(); for (let i = 0; i < s.length; i++) m.set(s[i], i); for (const c of ["a", "b", "\u00e9", "\u00ff"]) h.add(m.get(c)); }
  console.log("chars", h.get(), "\u4e2da"[1] + "\u4e2db"[1], ("\u4e2d\u00e9"[1] + "\u4e2d").length);
}

{
  const h = hash(); const cs = ["a", "b", "Z", "\u00e9", "\u4e2d", "\ud83d\ude00", "\uffff", "1", ""];
  for (let i = 0; i < 3000; i++) { const a = Array.from({ length: rnd(20) }, () => rnd(9) ? pick(cs) + pick(cs) + pick(cs) : pick([1, 10, 2, null, undefined, true, NaN, -1])); if (rnd(5) === 0) delete a[rnd(5)]; h.add(JSON.stringify(a.slice().sort())); h.add(a.toSorted().length); h.add(JSON.stringify(a.map(String).sort().reverse())); }
  console.log("sort", h.get());
}

{
  const h = hash(); const seg = ["a", "bc", ".", "..", "...", ".x", "x.", "..y", "", "\u4e2d", "\u00e9", "/", "//", "a.b", " "];
  const p = () => { let s = rnd(3) ? "" : "/"; for (let k = rnd(6); k > 0; k--) s += pick(seg) + (rnd(4) ? "/" : ""); return s; };
  for (let i = 0; i < 30000; i++) { const a = p(), b = p(), c = p(); for (const P of [path.posix]) { h.add(P.normalize(a)); h.add(P.join(a, b, c)); h.add(P.join(a)); h.add(P.basename(a)); h.add(P.dirname(a)); h.add(P.extname(a)); } h.add(path.posix.resolve("/r", a, b)); h.add(path.posix.resolve("/" + a)); h.add(path.posix.relative("/q/" + a, "/q/" + b)); }
  h.add(path.posix.join()); h.add(path.resolve() === process.cwd()); h.add(path.resolve("x") === process.cwd() + path.sep + "x"); h.add(attempt(() => path.posix.join("a", 5))); h.add(attempt(() => path.posix.normalize(null)));
  console.log("path", h.get());
}

{
  const ascii = "aAbBcCzZ0192";
  const wide = ascii + "\u00e9\u00c9uUo";
  const word = (set) => { let s = ""; const n = rnd(7); for (let i = 0; i < n; i++) s += set[rnd(set.length)]; return s; };
  const cols = [];
  for (const loc of [undefined, "en", "de", "de-u-co-phonebk", "th", "sv", "en-u-kn", "en-u-kf-upper"]) for (const opt of [undefined, { numeric: true }, { sensitivity: "base" }, { sensitivity: "accent" }, { sensitivity: "case", caseFirst: "upper" }, { caseFirst: "upper", numeric: true }, { ignorePunctuation: true }, { usage: "search" }]) cols.push([loc, opt, new Intl.Collator(loc, opt)]);
  for (const [name, set] of [["ascii", ascii], ["wide", wide], ["digits", "0123aA"]]) {
    for (const [loc, opt, c] of cols) {
      const h = hash();
      for (let i = 0; i < 1500; i++) { const a = word(set), b = rnd(3) ? word(set) : rnd(2) ? a.toUpperCase() : a + word(set); h.add(c.compare(a, b)); if (i < 60) h.add(a.localeCompare(b, loc, opt)); }
      console.log("locale", name, loc, JSON.stringify(opt), h.get());
    }
    const h = hash();
    for (let i = 0; i < 3000; i++) { const a = word(set), b = word(set); h.add(a.localeCompare(b)); h.add(a.localeCompare(b, pick(["en", "de", "th", undefined]))); }
    console.log("locale plain", name, h.get());
  }
  let bad = 0; try { "a".localeCompare("b", "x_y"); } catch (e) { bad = e.name; } console.log("locale invalid", bad);
}

{
  let seed = 7; const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return Math.floor((seed / 4294967296) * n); };
  let h = 0; const add = (s) => { for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0; };
  const lo = -62167219200000, hi = 253402300800000;
  for (let i = 0; i < 60000; i++) { const t = lo - 1e12 + rnd(4294967296) * 1e5 % (hi - lo + 2e12) + rnd(1e6); const s = new Date(t).toISOString(); add(s); if (Date.parse(s) !== t) { console.log("round trip", t, s, Date.parse(s)); break; } }
  for (let y = 0; y < 10000; y += 7) for (const m of [0, 1, 2, 11]) { const d = new Date(Date.UTC(2000, m, 28)); d.setUTCFullYear(y); for (let k = 0; k < 4; k++) { add(d.toISOString()); add(String(Date.parse(d.toISOString()))); d.setUTCDate(d.getUTCDate() + 1); } }
  console.log(h);
  for (const t of [0, -1, 1, lo, lo - 1, lo + 5097600000 - 1, lo + 5097600000, hi - 1, hi, 1.7e12, 951782400000, 951868800000, 1.5, -1.5, 8.64e15, -8.64e15]) console.log(new Date(t).toISOString());
  for (const s of ["2024-02-29T23:59:59.999Z", "2023-02-31T00:00:00.000Z", "2024-13-01T00:00:00.000Z", "2024-00-01T00:00:00.000Z", "2024-01-32T00:00:00.000Z", "2024-01-00T00:00:00.000Z", "2024-01-01T24:00:00.000Z", "2024-01-01T24:00:00.001Z", "2024-01-01T23:60:00.000Z", "2024-01-01T23:59:60.000Z", "2024-01-01 23:59:00.000Z", "2024-01-01t23:59:00.000z", "0000-01-01T00:00:00.000Z", "0000-02-29T00:00:00.000Z", "0000-03-01T00:00:00.000Z", "9999-12-31T23:59:59.999Z", "2024-01-01T00:00:00.00aZ", "2024-1-011T00:00:00.000Z", "+02024-01-01T00:00:00.00Z", "2024-01-01T00:00:00.123+", "2024-01-01T00:00:00.1234", "2024-01-01T00:00:00.12Z", "2024-01-01T00:00:00Z", "2024-01-01", "2024", ""]) console.log(s, Date.parse(s), new Date(s).getTime());
}

{
  const P = (1n << 255n) - 19n;
  const keys = [
    0n, 1n, -1n, 42n, -42n,
    0x7fffffffn, 0x80000000n, -0x80000000n, 0xffffffffn, -0xffffffffn,
    0x100000000n, -0x100000000n,
    (1n << 40n) | 0xdeadbeefn, -((1n << 40n) | 0xdeadbeefn),
    (1n << 50n) - 1n, 1n << 50n, (1n << 51n) - 1n, 1n << 51n, -(1n << 51n),
    (1n << 64n) - 1n, 1n << 64n, -(1n << 64n),
    P - 1n, -(P - 1n), P,
    325606250916557431795983626356110631294008115727848805560023387167927233504n,
    39382357235489614581723060781553021112529911719440698176882885853963445705823n,
  ];
  const s = new Set(keys);
  const m = new Map();
  for (let i = 0; i < keys.length; i++) m.set(keys[i], i);
  const out = [s.size, m.size];
  for (let i = 0; i < keys.length; i++) {
    const fresh = (keys[i] + 1n) - 1n;
    out.push(s.has(fresh), m.get(fresh) === i, s.has(fresh + 7n));
    m.set(fresh, i + 100);
  }
  out.push(m.size, m.get((P - 1n) + 0n));
  // Distinctness between BigInt and Number keys in Set/Map.
  s.add(0); s.add(1);
  out.push(s.has(0), s.has(0n), s.has(1), s.has(1n), s.size);
  out.push(s.delete((P - 1n) + 0n), s.has((P - 1n) + 0n), m.delete((P - 1n) + 0n), m.has((P - 1n) + 0n));
  console.log("bigint-collections", out.join(","));
}
