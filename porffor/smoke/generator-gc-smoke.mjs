// Collection must keep what only an unstarted generator or a closure environment holds.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const make = (n) => Array.from({ length: 40 }, (_, i) => ({ id: `${n}-${i}`, text: "x".repeat(20) }));
function gen(records) { function* chunks() { for (let i = 0; i < records.length; i++) yield JSON.stringify(records[i]); } return chunks(); }
function genArg(records) { return (function* (r) { for (const x of r) yield JSON.stringify(x); })(records); }
async function* agen(records) { for (const x of records) yield JSON.stringify(x); }
async function consume(it, n, kind) {
  await sleep(1); await sleep(5); let i = 0;
  for await (const s of it) { const v = JSON.parse(s); if (v.id !== `${n}-${i}`) throw new Error(`${kind} ${n}: ${s.slice(0, 60)}`); i++; }
  if (i !== 40) throw new Error(`${kind} ${n}: ${i} items`);
}
function closures(records) { let a = records, b = [records], c = { records }; return { *[Symbol.iterator]() { for (const x of [a, b[0], c.records][a.length % 3]) yield JSON.stringify(x); } }; }

const kinds = { closure: gen, argument: genArg, async: agen, environment: closures };
for (const [kind, create] of Object.entries(kinds)) {
  for (let round = 0; round < 8; round++) {
    const jobs = Array.from({ length: 40 }, (_, n) => consume(create(make(n)), n, kind));
    for (let k = 0; k < 20; k++) {
      Array.from({ length: 2000 }, (_, i) => ({ i, s: "y" + i }));
      await sleep(0);
    }
    await Promise.all(jobs);
  }
}
console.log("Native generator collection checks passed");
