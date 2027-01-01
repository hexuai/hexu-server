# xterm for the native daemon

Compiled from xterm.js TS sources (minified npm bundles fail under Porffor: `@xterm/headless` misdetects browser, throws `"Cannot access 'e' before initialization"`). `make porffor-xterm` builds JS; Makefile aliases `@xterm/headless`, `@xterm/addon-serialize`, `@xterm/addon-unicode-graphemes` to it.

## Layout

- `upstream/`: generated (edit `local.patch`, never these).
- `scripts/vendor.ts`: rebuilds `upstream/` from xterm.js clone (copies pins, rewrites imports to relative paths, applies `local.patch`; `--check` verifies).
- `headless.ts`, `addon-serialize.ts`, `addon-unicode-graphemes.ts`: entrypoints.

`local.patch`: sets `isNode = true` in `Platform.ts` (Porffor `navigator.userAgent` differs from Node); array join vs `+=` in `SerializeAddon.ts` and `utf32ToString` (-64% ins); fixes one `SerializeAddon.ts` type import to match headless. After editing patch/pins/Porffor, run `make porffor-xterm-check` (needs `make porffor-deps`; compares `native/porffor/xterm-smoke.mjs` vs npm on Node).

## Upstream

- `@xterm/headless` 6.1.0-beta.334 (`08829c7eb6279dda2a9e86df901353a1a89858ca`)
- `@xterm/addon-unicode-graphemes` 0.5.0-beta.330 (`08829c7eb6279dda2a9e86df901353a1a89858ca`)
- `@xterm/addon-serialize` 0.14.0 (`f447274f430fd22513f6adbf9862d19524471c04`)

Pins match `package.json` `commit`. Headless `sourcesContent` and `SerializeAddon.ts` match byte-for-byte; type modules (`*/Types.ts`, `data/EscapeSequences.ts`, typings) come from those commits. `SerializeAddon` shares headless's `src/browser/Types.ts` and `src/common/Color.ts` (diffs: imports/types/`parseInt` radix/`transparent`; none on addon path).

## Limits

- `SerializeAddon.serializeAsHTML({ onlySelection: true })` throws `TypeError` (matches Node headless).
- Untested natively: OSC 52, kitty keyboard/image protocols.
