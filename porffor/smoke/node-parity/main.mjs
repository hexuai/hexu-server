// Prints results of the builtins and runtime modules our Porffor patches rewrite. The check compares
// the native output with Node's, so known differences from Node are left out.
import "./bytes.mjs";
import "./json.mjs";
import "./values.mjs";
import "./objects.mjs";
import "./reads.mjs"; // last: it edits built-in prototypes

const readline = await import("node:readline");
const { createInterface, Interface } = await import("node:readline/promises");
console.log("lazy readline", readline.promises.Interface === Interface, Interface.name, typeof createInterface);
