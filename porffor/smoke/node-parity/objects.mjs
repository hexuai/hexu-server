// Object spreads, literals, wide classes, setters found while appending, and large objects.
// Node puts accessors last in a literal with computed keys, so those keys are printed sorted.
import { attempt } from "./helpers.mjs";

{
  class P { constructor() { this.a = 1; } get q() { return 2; } }
  const sy = Symbol("s"); const def = Object.defineProperty({ a: 1 }, "h", { value: 2, enumerable: false }); const big = {}; for (let i = 0; i < 90; i++) big["k" + i] = i;
  const nul = Object.create(null); nul.a = 1; const inh = Object.create({ z: 1 }); inh.a = 5; const getter = { a: 1, get b() { return this.a + 1; } };
  for (const v of [{}, { a: 1 }, { a: 1, b: "x", c: null, d: [1], e: true, f: 2, g: 3, h: 4, i: 5, j: 6 }, new P(), def, big, nul, inh, getter, Object.freeze({ a: 1, b: 2 }), { [sy]: 1, b: 2 }, [1, 2, 3], "abc", null, undefined, 5, new Date(0), { 2: "b", 1: "a", x: 1 }]) {
    const s = { ...v }, t = { ...v, a: 9 }, u = { x: 0, ...v, y: 1 }, w = { ...v, ...{ a: 3, n: 4 } };
    s.extra = 1; delete t.a;
    console.log("spread", JSON.stringify([s, t, u, w]), Object.getPrototypeOf(s) === Object.prototype, s instanceof P, s.q, Object.isFrozen(s), sy in s, JSON.stringify(Object.getOwnPropertyDescriptors(w)).length);
  }
  const src = { a: { n: 1 }, b: 2 }; const cp = { ...src }; cp.b = 5; cp.a.n = 7; console.log("spread alias", src.b, src.a.n, Object.keys(cp).join());
  let keep = []; for (let i = 0; i < 50000; i++) { const o = { ...src, i, s: "v" + i }; if (i % 100 === 0) keep.push(o); } let sum = 0; for (const o of keep) sum += o.i + o.s.length + o.b; console.log("spread gc", sum);
}

{
  const log = []; const note = (...a) => log.push(a.join(":"));
  class A { constructor(v) { this.x = v; this.y = v + 1; } } class B extends A { constructor(v) { super(v); this.z = v; } }
  const mk = (n) => { let s = 0; for (let i = 0; i < n; i++) { const b = new B(i); s += b.x + b.y + b.z + Object.keys(b).length; } return s; };
  note(mk(50));
  Object.defineProperty(A.prototype, "y", { set(v) { note("setY", v); }, get() { return -1; }, configurable: true }); note(mk(3)); delete A.prototype.y; note(mk(3));
  Object.defineProperty(B.prototype, "z", { value: 7, writable: false, configurable: true }); note(attempt(() => mk(1))); delete B.prototype.z; note(mk(3));
  const old = Object.getPrototypeOf(A.prototype); const px = new Proxy({}, { set(t, k, v, r) { note("proxy", String(k), v); return true; }, get() { return 1; }, has(t, k) { return false; } });
  Object.setPrototypeOf(A.prototype, px); note(mk(1)); Object.setPrototypeOf(A.prototype, old); note(mk(2));
  const fz = (i) => { const q = new A(i); if (i === 5) Object.preventExtensions(q); q.late = i; return Object.keys(q).length; }; for (let i = 0; i < 8; i++) note(attempt(() => fz(i)));
  class Many { constructor(i) { this.a = i; this.b = i; this.c = i; this.d = i; this.e = i; this.f = i; this.g = i; this.h = i; this.i = i; this.j = i; this.k = i; this.l = i; this.m = i; this.n = i; this.o = i; this.p = i; this.q = i; this.r = "s" + i; } } const keep = []; for (let i = 0; i < 20000; i++) { const m = new Many(i); if (i % 50 === 0) keep.push(m); } let t = 0; for (const m of keep) t += m.a + m.i + m.q + m.r.length + Object.keys(m).length; note("many", t);
  const viaProxyProto = Object.create(px); viaProxyProto.w = 1; note("own", Object.keys(viaProxyProto).length);
  console.log("setters", log.join(" "));
}

{
  const show = (o) => JSON.stringify(Object.entries(Object.getOwnPropertyDescriptors(o)).map(([k, d]) => [k, "value" in d ? (typeof d.value === "function" ? "function" : String(d.value)) : "accessor", d.writable, d.enumerable, d.configurable]));
  const build = (a, b, i) => ({ id: i, ...a, name: "n" + i, ...(i % 2 ? { odd: i } : {}), size: [i], ...b, id: i * 2, last: null, name: "again" + i });
  const parts = [{}, { x: 1 }, { id: 9, last: 3 }, { size: 1, name: 2, q: 3 }, null, undefined, "ab", [7, 8], { get x() { return "got"; } }, Object.create({ inherited: 1 }), Object.assign(Object.create(null), { z: 1 }), Object.fromEntries(Array.from({ length: 70 }, (_, i) => ["k" + i, i]))];
  for (let i = 0; i < 6; i++) for (const a of parts) for (const b of parts) { const o = build(a, b, i); if (i === 1 || i > 4) console.log(show(o).length > 900 ? show(o).length : show(o), Object.keys(o).length); }
  const special = (a, i) => ({ ...a, 5: "five", "k-e": i, __proto__: { p: 1 }, after: i, get acc() { return i; }, acc2: 1, method() { return super.p; }, [`c${i}`]: 1, tail: 2 });
  for (let i = 0; i < 3; i++) for (const a of parts.slice(0, 5)) { const o = special(a, i); console.log(show(o).slice(2, -2).split("],[").sort().join(), o.p, o.method(), Object.getPrototypeOf(o).p); }
  const shared = { a: 1 }; const copies = []; for (let i = 0; i < 5; i++) { const o = { ...shared, a: i, b: () => i, a2: { i } }; copies.push(o); if (i === 2) { delete o.a; o.a = "re"; Object.freeze(o); } } console.log(copies.map((o) => `${Object.keys(o)}:${o.a}:${o.b()}:${o.a2.i}:${Object.isFrozen(o)}`).join(" "));
  const names = Array.from({ length: 300 }, (_, i) => `f${i}`);
  class Wide {
    f0 = 0; f1 = 1; f2 = 2; f3 = 3; f4 = 4; f5 = 5; f6 = 6; f7 = 7;
    f8 = 8; f9 = 9; f10 = 10; f11 = 11; f12 = 12; f13 = 13; f14 = 14; f15 = 15;
    f16 = 16; f17 = 17; f18 = 18; f19 = 19; f20 = 20; f21 = 21; f22 = 22; f23 = 23;
    f24 = 24; f25 = 25; f26 = 26; f27 = 27; f28 = 28; f29 = 29; f30 = 30; f31 = 31;
    f32 = 32; f33 = 33; f34 = 34; f35 = 35; f36 = 36; f37 = 37; f38 = 38; f39 = 39;
    f40 = 40; f41 = 41; f42 = 42; f43 = 43; f44 = 44; f45 = 45; f46 = 46; f47 = 47;
    f48 = 48; f49 = 49; f50 = 50; f51 = 51; f52 = 52; f53 = 53; f54 = 54; f55 = 55;
    f56 = 56; f57 = 57; f58 = 58; f59 = 59; f60 = 60; f61 = 61; f62 = 62; f63 = 63;
    f64 = 64; f65 = 65; f66 = 66; f67 = 67; f68 = 68; f69 = 69; f70 = 70; f71 = 71;
    f72 = 72; f73 = 73; f74 = 74; f75 = 75; f76 = 76; f77 = 77; f78 = 78; f79 = 79;
    f80 = 80; f81 = 81; f82 = 82; f83 = 83; f84 = 84; f85 = 85; f86 = 86; f87 = 87;
    f88 = 88; f89 = 89; f90 = 90; f91 = 91; f92 = 92; f93 = 93; f94 = 94; f95 = 95;
    f96 = 96; f97 = 97; f98 = 98; f99 = 99; f100 = 100; f101 = 101; f102 = 102; f103 = 103;
    f104 = 104; f105 = 105; f106 = 106; f107 = 107; f108 = 108; f109 = 109; f110 = 110; f111 = 111;
    f112 = 112; f113 = 113; f114 = 114; f115 = 115; f116 = 116; f117 = 117; f118 = 118; f119 = 119;
    constructor(k) {
      this.f120 = k + 120; this.f121 = k + 121; this.f122 = k + 122; this.f123 = k + 123; this.f124 = k + 124; this.f125 = k + 125; this.f126 = k + 126; this.f127 = k + 127;
      this.f128 = k + 128; this.f129 = k + 129; this.f130 = k + 130; this.f131 = k + 131; this.f132 = k + 132; this.f133 = k + 133; this.f134 = k + 134; this.f135 = k + 135;
      this.f136 = k + 136; this.f137 = k + 137; this.f138 = k + 138; this.f139 = k + 139; this.f140 = k + 140; this.f141 = k + 141; this.f142 = k + 142; this.f143 = k + 143;
      this.f144 = k + 144; this.f145 = k + 145; this.f146 = k + 146; this.f147 = k + 147; this.f148 = k + 148; this.f149 = k + 149; this.f150 = k + 150; this.f151 = k + 151;
      this.f152 = k + 152; this.f153 = k + 153; this.f154 = k + 154; this.f155 = k + 155; this.f156 = k + 156; this.f157 = k + 157; this.f158 = k + 158; this.f159 = k + 159;
      this.f160 = k + 160; this.f161 = k + 161; this.f162 = k + 162; this.f163 = k + 163; this.f164 = k + 164; this.f165 = k + 165; this.f166 = k + 166; this.f167 = k + 167;
      this.f168 = k + 168; this.f169 = k + 169; this.f170 = k + 170; this.f171 = k + 171; this.f172 = k + 172; this.f173 = k + 173; this.f174 = k + 174; this.f175 = k + 175;
      this.f176 = k + 176; this.f177 = k + 177; this.f178 = k + 178; this.f179 = k + 179; this.f180 = k + 180; this.f181 = k + 181; this.f182 = k + 182; this.f183 = k + 183;
      this.f184 = k + 184; this.f185 = k + 185; this.f186 = k + 186; this.f187 = k + 187; this.f188 = k + 188; this.f189 = k + 189; this.f190 = k + 190; this.f191 = k + 191;
      this.f192 = k + 192; this.f193 = k + 193; this.f194 = k + 194; this.f195 = k + 195; this.f196 = k + 196; this.f197 = k + 197; this.f198 = k + 198; this.f199 = k + 199;
      this.f200 = k + 200; this.f201 = k + 201; this.f202 = k + 202; this.f203 = k + 203; this.f204 = k + 204; this.f205 = k + 205; this.f206 = k + 206; this.f207 = k + 207;
      this.f208 = k + 208; this.f209 = k + 209; this.f210 = k + 210; this.f211 = k + 211; this.f212 = k + 212; this.f213 = k + 213; this.f214 = k + 214; this.f215 = k + 215;
      this.f216 = k + 216; this.f217 = k + 217; this.f218 = k + 218; this.f219 = k + 219; this.f220 = k + 220; this.f221 = k + 221; this.f222 = k + 222; this.f223 = k + 223;
      this.f224 = k + 224; this.f225 = k + 225; this.f226 = k + 226; this.f227 = k + 227; this.f228 = k + 228; this.f229 = k + 229; this.f230 = k + 230; this.f231 = k + 231;
      this.f232 = k + 232; this.f233 = k + 233; this.f234 = k + 234; this.f235 = k + 235; this.f236 = k + 236; this.f237 = k + 237; this.f238 = k + 238; this.f239 = k + 239;
      this.f240 = k + 240; this.f241 = k + 241; this.f242 = k + 242; this.f243 = k + 243; this.f244 = k + 244; this.f245 = k + 245; this.f246 = k + 246; this.f247 = k + 247;
      this.f248 = k + 248; this.f249 = k + 249; this.f250 = k + 250; this.f251 = k + 251; this.f252 = k + 252; this.f253 = k + 253; this.f254 = k + 254; this.f255 = k + 255;
      this.f256 = k + 256; this.f257 = k + 257; this.f258 = k + 258; this.f259 = k + 259; this.f260 = k + 260; this.f261 = k + 261; this.f262 = k + 262; this.f263 = k + 263;
      this.f264 = k + 264; this.f265 = k + 265; this.f266 = k + 266; this.f267 = k + 267; this.f268 = k + 268; this.f269 = k + 269; this.f270 = k + 270; this.f271 = k + 271;
      this.f272 = k + 272; this.f273 = k + 273; this.f274 = k + 274; this.f275 = k + 275; this.f276 = k + 276; this.f277 = k + 277; this.f278 = k + 278; this.f279 = k + 279;
      this.f280 = k + 280; this.f281 = k + 281; this.f282 = k + 282; this.f283 = k + 283; this.f284 = k + 284; this.f285 = k + 285; this.f286 = k + 286; this.f287 = k + 287;
      this.f288 = k + 288; this.f289 = k + 289; this.f290 = k + 290; this.f291 = k + 291; this.f292 = k + 292; this.f293 = k + 293; this.f294 = k + 294; this.f295 = k + 295;
      this.f296 = k + 296; this.f297 = k + 297; this.f298 = k + 298; this.f299 = k + 299;
    }
    sum() { return this.f0 + this.f63 + this.f64 + this.f119 + this.f200 + this.f255 + this.f256 + this.f299; }
    get mid() { return this.f150; }
  }
  const wides = Array.from({ length: 5 }, (_, i) => new Wide(i)); for (const w of wides) { w.f64++; w.extra = w.sum(); delete w.f10; w.f10 = "back"; }
  console.log(wides.map((w) => [w.sum(), w.extra, w.mid, Object.keys(w).length, Object.keys(w).at(-1), names.reduce((t, k) => t + Number(w[k] === "back" ? 0 : w[k]), 0)].join()).join(" "));
  class Locked { constructor() { this.a = 1; Object.defineProperty(this, "ro", { value: 1 }); } } try { new Locked().ro = 2; } catch (e) { console.log(e.name); }
  const dict = {}; for (let i = 0; i < 200; i++) dict["key" + i] = i; for (let i = 0; i < 200; i += 3) delete dict["key" + i]; console.log(Object.keys(dict).length, dict.key1, dict.key3, "key4" in dict);
  let bytes = 0; for (let i = 0; i < 30000; i++) { const o = { ...shared, a: "s" + i, b: [i], c: { i } }; bytes += o.a.length + o.b[0] + o.c.i; } console.log(bytes);
}

// an object holds 65,535 keys natively: past that it must throw and keep what it has
{
  const o = {}; let failed = 0;
  try { for (let i = 0; i < 70000; i++) o["k" + i] = i; } catch (e) { failed = e.name; }
  const count = Object.keys(o).length;
  console.log("large", failed === 0 ? count === 70000 : failed === "RangeError" && count === 65535, o.k0, o.k65534);
}
