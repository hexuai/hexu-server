// Drives the vendored xterm sources as Paseo's terminal engine does and prints what comes out.
// `make porffor-xterm-check` compares that with the npm packages under Node.
import xterm from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import { UnicodeGraphemesAddon } from "@xterm/addon-unicode-graphemes";

const ESC = "\x1b";
const ST = `${ESC}\\`;
const FAMILY = "👩‍👩‍👧";

function fingerprint(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return `${hash.toString(16)} (${text.length} characters)`;
}
const show = (name, text) => console.log(name, text.length > 300 ? fingerprint(text) : JSON.stringify(text));

// the same numbers in every runtime
let seed = 1;
const random = (below) => {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return (seed >>> 8) % below;
};
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

function open(options = {}) {
  const terminal = new xterm.Terminal({ rows: 24, cols: 80, scrollback: 1000, allowProposedApi: true, ...options });
  terminal.loadAddon(new UnicodeGraphemesAddon());
  const serializer = new SerializeAddon();
  terminal.loadAddon(serializer);
  return { terminal, serializer, log: [], write: (data) => new Promise((done) => terminal.write(data, done)) };
}

function lines(buffer) {
  const rows = [];
  for (let y = 0; y < buffer.length; y++) {
    const line = buffer.getLine(y);
    rows.push((line.isWrapped ? "~" : "") + line.translateToString(true));
  }
  return rows.join("\n");
}

function state({ terminal, serializer }) {
  const buffer = terminal.buffer.active;
  const { coreService, mouseStateService } = terminal._core;
  return JSON.stringify([
    serializer.serialize({}), buffer.type, buffer.cursorX, buffer.cursorY, buffer.baseY, terminal.modes,
    coreService.isCursorHidden, coreService.decPrivateModes, mouseStateService.activeEncoding, lines(buffer),
  ]);
}

const cases = {
  async engine() {
    const x = open();
    const { terminal, log } = x;
    const { parser } = terminal;
    parser.registerCsiHandler({ final: "c" }, (p) => { log.push(`da${p.length}`); return p.length === 0 || p[0] === 0; });
    parser.registerCsiHandler({ final: "n" }, () => { log.push(`cursor ${terminal.buffer.active.cursorX}`); return true; });
    parser.registerCsiHandler({ prefix: "?", final: "h" }, (p) => { log.push(`set ${p}`); return false; });
    parser.registerCsiHandler({ prefix: "?", intermediates: "$", final: "p" }, (p) => { log.push(`query ${p}`); return p[0] === 2031; });
    parser.registerEscHandler({ final: "c" }, () => { log.push("reset"); return false; });
    for (const code of [10, 11, 12]) parser.registerOscHandler(code, (data) => { log.push(code + data); return data === "?"; });
    parser.registerOscHandler(633, (data) => { log.push(data); return true; });
    terminal.onTitleChange((title) => log.push(`title ${title}`));
    terminal.onData((data) => log.push(`data ${data}`));
    await x.write(`hi${ESC}[c${ESC}[6n${ESC}[?2031h${ESC}[?2004h${ESC}[?2031$p${ESC}[?1$p${ESC}]0;a title\x07`);
    await x.write(`${ESC}]10;?${ST}${ESC}]11;#123456\x07${ESC}]633;D;0\x07${ESC}[>c`);
    await x.write(`${ESC}[?1006;1003h${ESC}[3 q${ESC}[?25l${ESC}[?12h${ESC}[4h${ESC}[20hx\ny${ESC}[20l\nz${ESC}[4l`);
    show("engine", state(x));
    await x.write(`${ESC}cafter`);
    show("engine reset", state(x));
    show("engine log", JSON.stringify(log));
    terminal.dispose();
    terminal.dispose();
  },
  async charsets() {
    const x = open();
    for (const set of "0AB45CR67EHKQ=YZ") await x.write(`${ESC}(${set}#@[\\]^_\`{|}~abc${ESC}(B\r\n`);
    await x.write(`${ESC})0\x0elqqk\x0fplain${ESC}*0${ESC}n|x${ESC}o\r\n`);
    show("charsets", state(x));
  },
  async unicode() {
    const x = open({ cols: 20, rows: 8 });
    await x.write(`e\u0301a\u0300\u0316 ${FAMILY} 🇩🇪🇯🇵 日本語テキスト 한국어 ก็ नि ☺️ \u200bx 👍🏽 end\r\n`);
    show("unicode", state(x));
    for (const [cols, rows] of [[7, 8], [33, 4], [2, 3], [20, 30]]) {
      x.terminal.resize(cols, rows);
      show(`unicode ${cols}x${rows}`, state(x));
    }
    for (const version of ["6", "15"]) {
      x.terminal.unicode.activeVersion = version;
      await x.write(`e\u0301 日本 ${FAMILY} \u{20000}|`);
      show(`unicode ${version}`, state(x));
    }
  },
  async random() {
    const x = open({ cols: 40, rows: 10, scrollback: 60 });
    const steps = [
      () => `${ESC}[${30 + random(8)};${40 + random(8)}m`,
      () => `${ESC}[38;5;${random(256)}m`,
      () => `${ESC}[48;2;${random(256)};${random(256)};${random(256)}m`,
      () => `${ESC}[${[1, 2, 3, 4, 5, 7, 8, 9, 21, 53, 22, 23, 24, 27, 29, 39, 49, 55][random(18)]}m`,
      () => `${ESC}[4:${random(6)}m${ESC}[58:2::${random(256)}:${random(256)}:7m`,
      () => `${ESC}[${random(12)};${random(42)}H`,
      () => `${ESC}[${random(6)}${"ABCDEFGIJKLMPSTXZ@b`ade"[random(23)]}`,
      () => `${ESC}[${random(5) + 1};${random(5) + 6}r`,
      () => ESC + "78DEMH"[random(6)],
      () => `${ESC}]8;id=l${random(3)};http://e.x/${random(9)}\x07link${ESC}]8;;\x07`,
      () => "\r\n",
      () => "text wide 漢字 ".slice(0, random(14)),
    ];
    for (let round = 0; round < 15; round++) {
      let data = "";
      for (let i = 0; i < 60; i++) data += steps[random(steps.length)]();
      await x.write(data);
      show(`random ${round}`, state(x));
    }
    show("random scrollback", x.serializer.serialize({ scrollback: 7 }));
    show("random range", x.serializer.serialize({ range: { start: 3, end: 9 }, excludeModes: true }));
    show("random html", x.serializer.serializeAsHTML({ includeGlobalBackground: true }));
    x.terminal.clear();
    show("random clear", state(x));
  },
  async screens() {
    const x = open({ cols: 30, rows: 6 });
    x.terminal.buffer.onBufferChange((buffer) => x.log.push(buffer.type));
    for (const mode of [47, 1047, 1049]) {
      await x.write(`${mode}${ESC}[3;5H${ESC}[?${mode}hALT${ESC}[2;2H${ESC}[31mred`);
      show(`screen ${mode} on`, state(x));
      await x.write(`${ESC}[?${mode}lback`);
      show(`screen ${mode} off`, state(x));
    }
    show("screens log", x.log.join());
  },
  async events() {
    const x = open({ cols: 20, rows: 4 });
    const { terminal, log } = x;
    const self = { calls: 0 };
    const first = terminal.onLineFeed(() => log.push("line1"));
    terminal.onLineFeed(function () { this.calls++; log.push("line2"); }, self);
    terminal.onBell((...args) => log.push(`bell${args.length}${args[0]}`));
    terminal.onCursorMove(() => log.push("cursor"));
    terminal.onWriteParsed(() => log.push("parsed"));
    terminal.onResize(({ cols, rows }) => log.push(`${cols}x${rows}`));
    terminal.onScroll((y) => log.push(`scroll${y}`));
    await x.write("a\r\nb\x07\x07\r\nc\r\nd\r\ne");
    await pause(5);
    first.dispose();
    first.dispose();
    await x.write("\r\nf");
    await pause(5);
    terminal.resize(10, 3);
    terminal.scrollLines(-2);
    terminal.scrollToBottom();
    terminal.dispose();
    show("events", log.join() + self.calls);
  },
  async options() {
    const x = open({ cols: 20, rows: 4, convertEol: true, tabStopWidth: 4 });
    const { terminal, log } = x;
    terminal._core.optionsService.onOptionChange((name) => log.push(`${name}=${terminal.options[name]}`));
    await x.write("a\nb\tc");
    terminal.options = { convertEol: false, cursorBlink: true, scrollback: 20 };
    await x.write("\nd\te");
    terminal.options.cursorWidth = 2.7;
    terminal.options.cursorStyle = "bar";
    for (const bad of [{ tabStopWidth: 0 }, { scrollback: -1 }, { cols: 5 }, { nope: 1 }]) {
      try { terminal.options = bad; log.push("accepted"); } catch (error) { log.push(error.message); }
    }
    log.push(String(Object.keys(terminal.options).length));
    show("options", state(x));
    show("options log", log.join("|"));
  },
  async logger() {
    const log = [];
    const level = (name) => function (message, ...rest) { log.push(name + this.tag + message + rest.length); };
    const logger = { tag: "!", trace: level("trace"), debug: level("debug"), info: level("info"), warn: level("warn"), error: level("error") };
    const x = open({ logLevel: "trace", logger });
    await x.write(`x${ESC}[99999z${ESC}]777;q\x07${ESC}P1$qzz${ST}${ESC}_Gq${ST}`);
    show("logger", log.join("|"));
  },
  async parsers() {
    const x = open({ cols: 30, rows: 6 });
    const { terminal, log } = x;
    const { parser } = terminal;
    terminal.onData((data) => log.push(`data ${data}`));
    terminal._core._inputHandler.onColor((event) => log.push(JSON.stringify(event)));
    const dcs = parser.registerDcsHandler({ intermediates: "+", final: "q" }, (data, p) => { log.push(`dcs ${data} ${p}`); return true; });
    const sequences = `${ESC}P$qm${ST}${ESC}P$qr${ST}${ESC}P$q q${ST}${ESC}P1;2+q544e${ST}`;
    await x.write(sequences);
    dcs.dispose();
    await x.write(sequences);
    await x.write(`${ESC}]4;1;rgb:ff/80/00;2;#abc;3;#aabbcc;4;#aaabbbccc;5;#aaaabbbbcccc;6;?\x07${ESC}]104;1\x07${ESC}]110\x07`);
    const slow = parser.registerCsiHandler({ final: "y" }, async (p) => { await pause(3); log.push(`async ${p}`); return true; });
    const quick = parser.registerCsiHandler({ final: "y" }, () => { log.push("sync"); return false; });
    await x.write(`A${ESC}[5yB${ESC}[6;7yC`);
    quick.dispose();
    slow.dispose();
    await x.write(`${ESC}[8yD`);
    const marker = terminal.registerMarker(0);
    marker.onDispose(() => log.push("marker gone"));
    marker.dispose();
    show("parsers", state(x));
    show("parsers log", JSON.stringify(log));
  },
  async large() {
    const x = open({ cols: 100, rows: 30 });
    let text = "";
    for (let i = 0; i < 6000; i++) text += `line ${i} ${"abc é漢 ".repeat(i % 7)}\r\n`;
    await x.write(text);
    show("large string", state(x));
    const bytes = new TextEncoder().encode(text);
    for (let i = 0; i < bytes.length; i += 4099) x.terminal.write(bytes.subarray(i, i + 4099));
    await x.write(bytes);
    show("large bytes", state(x));
  },
  async windows() {
    const x = open({ cols: 10, rows: 4, windowsPty: { backend: "conpty", buildNumber: 18000 } });
    await x.write(`0123456789\r\nabc\r\n0123456789${ESC}[3;1Hq`);
    show("windows", state(x));
  },
  async addons() {
    const { terminal, log } = open();
    const addon = { activate: ({ cols }) => log.push(`on ${cols}`), dispose: () => log.push("off") };
    terminal.loadAddon(addon);
    addon.dispose();
    terminal.dispose();
    show("addons", log.join());
  },
};

for (const [name, run] of Object.entries(cases)) {
  try { await run(); } catch (error) { show(`${name} failed`, String(error.message)); }
}
