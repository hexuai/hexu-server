// Parity helpers: a seeded generator and a digest for single-line comparison of long outputs.
export const generator = (seed) => {
  const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % n; };
  return { rnd, pick: (list) => list[rnd(list.length)] };
};
export const hash = () => { let h = 2166136261; return { add(s) { s = String(s); for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0; h = Math.imul(h ^ 7, 16777619) >>> 0; }, get: () => h.toString(16) }; };
export const attempt = (fn) => { try { return fn(); } catch (e) { return `${e.name}:${e.code}`; } };
