// Lazily loading node:readline must evaluate its promises interface after the base class.
const readline = await import("node:readline");
const promises = await import("node:readline/promises");
const { PassThrough } = await import("node:stream");

const input = new PassThrough();
const rl = promises.createInterface({ input, output: new PassThrough() });
const answer = rl.question("name? ");
input.write("paseo\n");
if ((await answer) !== "paseo") throw new Error("readline/promises question() lost its answer");
rl.close();
if (readline.promises.Interface !== promises.Interface) throw new Error("promises exports differ");
console.log("readline ok");
