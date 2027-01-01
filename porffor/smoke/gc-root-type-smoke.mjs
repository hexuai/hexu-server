// A user function can share its name with a builtin object. The collector must still trace that object
// as an object: read as a function, its header becomes a closure address inside the strings below.
const api = { performance(value) { return value + 1; } };
const named = function Math(value) { return value + 2; };

// The header holds the shape ID in its upper half, so unique shapes move that address into the heap.
const shapes = [];
for (let i = 0; i < 300; i++) shapes.push({ [`shape${i}`]: i });

performance.note = { text: ["kept", "by", "performance"].join(" ") };
Math.note = { text: ["kept", "by", "Math"].join(" ") };

// Each string fills an 8 KB page. Read as a closure environment its slot count is 0x656d6f68 ("home").
const path = "home/project/plugins/server/routing/timeline/";
const pages = [];
for (let i = 0; i < 8000; i++) pages.push("home".repeat(2036) + path.slice(0, 40) + String(i).padStart(4, "0"));

const counters = [];
for (let i = 0; i < 2000; i++) {
  let count = i;
  counters.push(() => count++);
}
let recent = [];
for (let i = 0; i < 1500000; i++) recent[i % 5000] = { i, text: `${path}${i}` };

const expect = (name, actual, expected) => {
  if (actual !== expected) throw new Error(`${name}: expected ${expected}, got ${actual}`);
};
expect("method", api.performance(1), 2);
expect("named function", named(1), 3);
expect("performance property", performance.note.text, "kept by performance");
expect("Math property", Math.note.text, "kept by Math");
expect("performance.now", typeof performance.now(), "number");
expect("Math.max", Math.max(1, 2), 2);
for (let i = 0; i < pages.length; i += 97) {
  expect(`page ${i} length`, pages[i].length, 8188);
  expect(`page ${i} end`, pages[i].slice(-4), String(i).padStart(4, "0"));
}
for (let i = 0; i < counters.length; i++) expect(`closure ${i}`, counters[i]() + counters[i](), i * 2 + 1);
for (const entry of recent) expect("recent object", entry.text, `${path}${entry.i}`);
expect("shapes", shapes[299].shape299, 299);
console.log("Native collector root type checks passed");
