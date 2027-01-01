// JSON.parse and JSON.stringify on valid, damaged and repeated-key input.
import { attempt, generator, hash } from "./helpers.mjs";

const { rnd, pick } = generator(777);

{
  const h = hash();
  const chars = ["a", "b", "\"", "\\", "\n", "\t", "\u0001", "\u001f", " ", "\u007f", "\u00e9", "\u00ff", "\u0100", "\u4e2d", "\ud83d\ude00", "\ud800", "/", "x"];
  const str = () => { let s = ""; const n = rnd(30), w = rnd(3); for (let i = 0; i < n; i++) s += w === 0 ? pick(chars) : w === 1 ? String.fromCharCode(97 + rnd(26)) : rnd(8) ? "q" : pick(chars); return s; };
  const val = (d) => { const k = rnd(d > 3 ? 6 : 8); if (k === 0) return null; if (k === 1) return rnd(2) === 0; if (k === 2) return pick([0, -0, 1, -1, 123456789012345, -999999999999999, 1234567890123456, 1e21, 1.5, -2.25e-7, 5e-324, 1.7976931348623157e308, 9007199254740993]); if (k < 6) return str(); if (k === 6) return Array.from({ length: rnd(5) }, () => val(d + 1)); const o = {}; for (let i = rnd(6); i > 0; i--) o[str()] = val(d + 1); return o; };
  for (let i = 0; i < 6000; i++) {
    const v = val(0), t = JSON.stringify(v, null, rnd(4) ? 0 : 2); h.add(t);
    const back = JSON.parse(t); h.add(JSON.stringify(back)); if (typeof back === "number") h.add(Object.is(back, -0));
    const cut = rnd(t.length + 1), bad = rnd(2) ? t.slice(0, cut) : t.slice(0, cut) + pick(["\"", "\\", "\u0002", ",", "}", "1", "\\u12", "\u4e2d", "-", "."]) + t.slice(cut + rnd(2));
    h.add(attempt(() => JSON.stringify(JSON.parse(bad))));
  }
  for (const t of ["-0", "0", "00", "-", "01", "1.", "1.0", "1e", "1e5", "1E+2", "-12", "123456789012345", "1234567890123456", "12345678901234567890", "\"abc", "\"a\u0001\"", "\"a\u0001", "\"aaaaaaaaaaaaaaaaaaaaaa\u0001bbbbbbbbbbbbbbbb\"", "\"aaaaaaaa\\n\u0003\"", "\"\\", "\"\\\"", "\"\\u00e9aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\u4e2d\"", "[1,2", "{\"a\":1,\"a\":2}", "{\"__proto__\":1}", " [ 1 , 2 ] ", "\"\u007f\""]) { const r = attempt(() => JSON.parse(t)); console.log("json", JSON.stringify(t), typeof r === "number" ? r + "/" + Object.is(r, -0) : JSON.stringify(r)); }
  h.add(JSON.stringify(JSON.parse("[1,{\"a\":2}]", (k, v, c) => typeof v === "number" ? v + 1 : v)));
  console.log("json", h.get());
}

{
  const h = hash(); const keys = ["a", "b", "ab", "abc", "id", "__proto__", "a\\nb", "a\nb", "toJSON", "0", "1", "10", "\u00e9", "\u4e2d", "", "x\"y", "constructor", "length", "a\\", "long key with spaces in it"];
  for (let i = 0; i < 8000; i++) {
    let t = "{"; const n = rnd(7); const ks = [];
    for (let k = 0; k < n; k++) { let q = JSON.stringify(pick(rnd(3) ? keys.slice(0, 5) : keys)); if (rnd(20) === 0) q = q.replace(/a/, "\\u0061"); ks.push(q); t += (k ? "," : "") + pick(["", " ", "\n"]) + q + pick(["", " "]) + ":" + pick(["1", "\"v\"", "null", "{\"a\":1,\"b\":[2]}", "[{\"a\":1},{\"a\":2,\"b\":3}]", "-0.5"]); }
    t += "}"; if (rnd(15) === 0) t = t.slice(0, rnd(t.length));
    const o = attempt(() => JSON.parse(t)); h.add(JSON.stringify(o)); if (o && typeof o === "object") { h.add(Object.keys(o).join("|")); h.add(Object.getPrototypeOf(o) === Object.prototype); for (const k of keys) h.add(Object.hasOwn(o, k) ? JSON.stringify(o[k]) : typeof o[k]); o.extra = i; if (rnd(4) === 0) delete o.a; h.add(JSON.stringify({ ...o, z: 1 })); }
  }
  const many = JSON.parse("[" + Array.from({ length: 3000 }, (_, i) => `{"id":${i},"name":"n${i}","k${i % 50}":${i},"nested":{"id":"${i}"}}`).join() + "]"); let s = 0; for (const m of many) s += m.id + m.name.length + m.nested.id.length; h.add(s);
  const wideObj = {}; for (let i = 0; i < 300; i++) wideObj["key" + i] = i; h.add(JSON.stringify(JSON.parse(JSON.stringify([wideObj, wideObj])))); console.log("jsonkeys", h.get());
}
