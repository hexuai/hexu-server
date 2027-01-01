// Regression check for Porffor call return type inference.
// A local variable, closure capture, parameter, or .call() receiver that shares a name with
// an unrelated typed function or class method must not inherit that function's return type.

class MetricsWindow {
  private count = 0;

  swap(): void {
    this.count += 1;
  }
}

function swap(): void {
  // Unrelated : void function with the same name as a local/closure callee.
}

function combine(a: number, b: number): number {
  return a + b;
}

function makeSwapper() {
  return (flag: number, x_2: bigint, x_3: bigint) => {
    if (flag === 1) return { x_2: x_3, x_3: x_2 };
    return { x_2, x_3 };
  };
}

// 1. Closure-captured local variable shadowing : void `swap` in object destructuring assignment
//    (matches @noble/curves/abstract/montgomery.js montgomeryLadder).
function runClosureDestructure() {
  const swap = makeSwapper();
  function ladder(bit: number, a: bigint, b: bigint): bigint {
    let x_2 = a;
    let x_3 = b;
    ({ x_2, x_3 } = swap(bit, x_2, x_3));
    return x_2 * 10n + x_3;
  }
  return [ladder(0, 2n, 3n), ladder(1, 2n, 3n)];
}

// 2. Local const variable shadowing : void `swap`.
function runLocalShadow() {
  const swap = (a: string, b: string) => ({ first: b, second: a });
  let first = "";
  let second = "";
  ({ first, second } = swap("left", "right"));
  return `${first}:${second}`;
}

// 3. Function parameters shadowing : void `swap` and : number `combine`.
function runParamShadow(
  swap: (v: number) => { value: number },
  combine: (a: string, b: string) => { joined: string },
) {
  let value = 0;
  ({ value } = swap(7));
  const { joined } = combine("ok", "!");
  return `${value}:${joined}`;
}

// 4. Shadowed variable invoked via .call(...).
function runDotCallShadow() {
  const swap = (x: number) => ({ doubled: x * 2 });
  let doubled = 0;
  ({ doubled } = swap.call(null, 21));
  return doubled;
}

const win = new MetricsWindow();
win.swap();
swap();

const closureRes = runClosureDestructure();
if (closureRes[0] !== 23n || closureRes[1] !== 32n) {
  throw new Error(`Closure-captured swap failed: ${closureRes.join(",")}`);
}

const localRes = runLocalShadow();
if (localRes !== "right:left") {
  throw new Error(`Local swap failed: ${localRes}`);
}

const paramRes = runParamShadow(
  (v) => ({ value: v + 1 }),
  (a, b) => ({ joined: a + b }),
);
if (paramRes !== "8:ok!") {
  throw new Error(`Parameter shadow failed: ${paramRes}`);
}

const dotCallRes = runDotCallShadow();
if (dotCallRes !== 42) {
  throw new Error(`Dot-call shadow failed: ${dotCallRes}`);
}

if (combine(19, 23) !== 42) {
  throw new Error("Non-shadowed typed function call failed");
}

console.log("Shadowed call return types stayed dynamic");
