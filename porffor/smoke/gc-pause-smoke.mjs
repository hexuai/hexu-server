// Holds a large live heap, allocates steadily, and checks that no reachable object is lost while
// full collections run. Prints how late a 1 ms timer fires, the delay a ping sees.
//   gc-pause-smoke [agents=40] [rounds=1500] [rows=200]
const [agents = 40, rounds = 1500, rowsPerRound = 200] = process.argv.slice(2).map(Number);
const ROWS = 4000;

const row = (agent, seq) => ({
  seq,
  agent,
  item: { type: seq % 3 ? "assistant_message" : "tool_call", text: `agent ${agent} row ${seq} ${"x".repeat(seq % 60)}` },
  ranges: [{ start: seq, end: seq + 1 }],
});
const verify = (value, agent, seq) => {
  if (value.seq !== seq || value.agent !== agent || value.ranges[0].start !== seq || value.ranges[0].end !== seq + 1 ||
      value.item.text !== `agent ${agent} row ${seq} ${"x".repeat(seq % 60)}`) {
    throw new Error(`row ${seq} of agent ${agent} is damaged: ${JSON.stringify(value)}`);
  }
};

// what the collector finds in other ways than through plain objects
let cleaned = 0;
const registry = new FinalizationRegistry((held) => {
  if (held.note !== `held ${held.id}`) throw new Error(`held value ${held.id} is damaged`);
  cleaned++;
});
const count = function* (from) { const box = { from }; for (let i = 0; ; i++) yield box.from + i; };
const oddity = (id) => {
  const fn = () => id;
  fn.extra = { id, text: `extra ${id}` };
  const started = count(id);
  started.next();
  registry.register({ id }, { id, note: `held ${id}` });
  return {
    id, fn, started, unstarted: count(id * 2), set: new Set([id, `s${id}`]), wide: Array.from({ length: 1500 }, (_, i) => ({ v: id + i })),
    symbolKeyed: { [Symbol.for(`k${id % 50}`)]: id }, bytes: new Uint8Array(20000).fill(id & 255),
  };
};
const verifyOddity = (o, id) => {
  if (o.id !== id || o.fn() !== id || o.fn.extra.id !== id || o.fn.extra.text !== `extra ${id}` || !o.set.has(id) || !o.set.has(`s${id}`) ||
      o.wide.length !== 1500 || o.wide[1499].v !== id + 1499 || o.wide[id % 1500].v !== id + (id % 1500) ||
      o.symbolKeyed[Symbol.for(`k${id % 50}`)] !== id || o.bytes[19999] !== (id & 255) || o.bytes[0] !== (id & 255)) throw new Error(`oddity ${id} is damaged`);
};
const oddities = Array.from({ length: 300 }, (_, id) => oddity(id));

const live = new Map();
const notes = new WeakMap();
const keys = [];
const refs = [];
for (let agent = 0; agent < agents; agent++) {
  const rows = [];
  for (let seq = 0; seq < ROWS; seq++) rows.push(row(agent, seq));
  live.set(agent, rows);
}
for (let i = 0; i < 2000; i++) {
  const key = { id: i };
  keys.push(key);
  notes.set(key, { note: `note ${i}` });
  refs.push(new WeakRef({ target: i }));
}

// like a ping: it waits for whatever the loop is busy with
const delays = [];
let due = performance.now() + 1, probing = true;
const probe = () => {
  delays.push(Math.max(0, performance.now() - due));
  if (!probing) return;
  due = performance.now() + 1;
  setTimeout(probe, 1);
};
setTimeout(probe, 1);

let round = 0, checked = 0, resurrected = [];
const tick = () => {
  round++;
  // replace rows of one agent: old objects die, new ones hang off an old array
  const agent = round % agents;
  const rows = live.get(agent);
  for (let i = 0; i < rowsPerRound; i++) {
    const seq = (round * 131 + i) % ROWS;
    verify(rows[seq], agent, seq);
    rows[seq] = row(agent, seq);
    checked++;
  }
  // die and be replaced as weak keys; one that is read back through a WeakRef must stay whole
  const k = round % keys.length;
  if (notes.get(keys[k]).note !== `note ${keys[k].id}`) throw new Error(`weak map entry ${k} is damaged`);
  keys[k] = { id: keys[k].id };
  notes.set(keys[k], { note: `note ${keys[k].id}` });
  const target = refs[k].deref();
  if (target) {
    if (target.target !== k) throw new Error(`weak reference ${k} is damaged`);
    resurrected.push([k, target]);
    if (resurrected.length > 500) resurrected = resurrected.slice(250);
  } else refs[k] = new WeakRef({ target: k });
  for (const [id, held] of resurrected) if (held.target !== id) throw new Error(`object kept from weak reference ${id} is damaged`);
  const slot = round % oddities.length, old = oddities[slot];
  verifyOddity(old, old.id);
  if (old.started.next().value !== old.id + 1) throw new Error(`generator ${old.id} is damaged`);
  if (old.unstarted.next().value !== old.id * 2) throw new Error(`unstarted generator ${old.id} is damaged`);
  oddities[slot] = oddity(old.id + 300);
  if (round < rounds) {
    setTimeout(tick, 2);
    return;
  }
  probing = false;
  for (const [id, all] of live) for (let seq = 0; seq < ROWS; seq++) verify(all[seq], id, seq);
  for (const key of keys) if (notes.get(key).note !== `note ${key.id}`) throw new Error("weak map entry is damaged");
  for (const o of oddities) verifyOddity(o, o.id);
  // most of what was registered is garbage by now, so a collector that frees nothing shows here
  if (rounds >= 1500 && cleaned < rounds / 4) throw new Error(`only ${cleaned} of ${rounds} dropped objects were collected`);
  delays.sort((a, b) => a - b);
  const at = (p) => delays[Math.min(delays.length - 1, Math.floor(delays.length * p))].toFixed(2);
  const memory = process.memoryUsage();
  console.log(JSON.stringify({
    rounds, checked, cleaned, heapMb: Math.round(memory.heapUsed / 1e6), rssMb: Math.round(memory.rss / 1e6),
    p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1), over2ms: delays.filter((d) => d > 2).length,
  }));
};
setTimeout(tick, 1);
