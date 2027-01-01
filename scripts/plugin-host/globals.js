// The timers run at the start of the run after they are due. The app runs the plugin then.
const __timers = {};
let __timerSeq = 1;
function __addTimer(cb, ms, repeats) {
  const id = __timerSeq++;
  const wait = typeof ms === "number" && ms > 0 ? ms : 0;
  if (typeof cb === "function") __timers[id] = { cb, due: Date.now() + wait, every: repeats ? wait : -1 };
  return id;
}
export function setTimeout(cb, ms) { return __addTimer(cb, ms, false); }
export function clearTimeout(id) { delete __timers[id]; }
export function setInterval(cb, ms) { return __addTimer(cb, ms, true); }
export function clearInterval(id) { delete __timers[id]; }
globalThis.__paseoFlushTimers = function() {
  const now = Date.now();
  const ids = Object.keys(__timers);
  for (let i = 0; i < ids.length; i++) {
    const timer = __timers[ids[i]];
    if (!timer || timer.due > now) continue;
    if (timer.every >= 0) timer.due = now + timer.every;
    else delete __timers[ids[i]];
    try { timer.cb(); } catch {}
  }
};
/** How long until the next timer is due, or -1 without one. */
globalThis.__paseoNextTimer = function() {
  const ids = Object.keys(__timers);
  let next = -1;
  const now = Date.now();
  for (let i = 0; i < ids.length; i++) {
    const wait = Math.max(0, __timers[ids[i]].due - now);
    if (next < 0 || wait < next) next = wait;
  }
  return next;
};

const __lsStore = {};
export const localStorage = {
  getItem(k) { return Object.prototype.hasOwnProperty.call(__lsStore, k) ? __lsStore[k] : null; },
  setItem(k, v) { __lsStore[k] = "" + v; },
  removeItem(k) { delete __lsStore[k]; },
  clear() {
    const ks = Object.keys(__lsStore);
    for (let i = 0; i < ks.length; i++) delete __lsStore[ks[i]];
  },
};

export class AbortController {
  constructor() {
    this.signal = { aborted: false, addEventListener() {}, removeEventListener() {} };
  }
  abort() {
    this.signal.aborted = true;
  }
}

export class URLSearchParams {
  constructor(init) {
    this._entries = [];
    if (typeof init === "string") {
      const s = init[0] === "?" ? init.slice(1) : init;
      if (s) {
        const parts = s.split("&");
        for (let i = 0; i < parts.length; i++) {
          const eq = parts[i].indexOf("=");
          if (eq >= 0) {
            this._entries.push([decodeURIComponent(parts[i].slice(0, eq)), decodeURIComponent(parts[i].slice(eq + 1))]);
          } else if (parts[i]) {
            this._entries.push([decodeURIComponent(parts[i]), ""]);
          }
        }
      }
    } else if (init && typeof init === "object") {
      const ks = Object.keys(init);
      for (let i = 0; i < ks.length; i++) {
        this._entries.push([ks[i], "" + init[ks[i]]]);
      }
    }
  }
  get(name) {
    for (let i = 0; i < this._entries.length; i++) {
      if (this._entries[i][0] === name) return this._entries[i][1];
    }
    return null;
  }
  has(name) { return this.get(name) !== null; }
  set(name, value) {
    this.delete(name);
    this._entries.push(["" + name, "" + value]);
  }
  append(name, value) { this._entries.push(["" + name, "" + value]); }
  delete(name) {
    const next = [];
    for (let i = 0; i < this._entries.length; i++) {
      if (this._entries[i][0] !== name) next.push(this._entries[i]);
    }
    this._entries = next;
  }
  toString() {
    const out = [];
    for (let i = 0; i < this._entries.length; i++) {
      out.push(encodeURIComponent(this._entries[i][0]) + "=" + encodeURIComponent(this._entries[i][1]));
    }
    return out.join("&");
  }
}

export class URL {
  constructor(raw, base) {
    const str = "" + (raw || "");
    const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:)(?:\/\/([^/?#]*))?([^?#]*)(\?[^#]*)?(#.*)?$/.exec(str);
    if (!m && !base) throw new TypeError("Invalid URL: " + str);
    const b = (!m && base) ? new URL(base) : null;
    this.protocol = m ? m[1].toLowerCase() : (b ? b.protocol : "https:");
    const auth = m ? (m[2] || "") : (b ? b.host : "");
    const at = auth.lastIndexOf("@");
    const hostPort = at >= 0 ? auth.slice(at + 1) : auth;
    const colon = hostPort.lastIndexOf(":");
    this.host = hostPort;
    this.hostname = colon >= 0 ? hostPort.slice(0, colon) : hostPort;
    this.port = colon >= 0 ? hostPort.slice(colon + 1) : "";
    this.origin = this.protocol + "//" + this.host;
    this.pathname = (m ? m[3] : str) || "/";
    this.search = (m && m[4]) || "";
    this.hash = (m && m[5]) || "";
    this.searchParams = new URLSearchParams(this.search);
    this.href = this.origin + this.pathname + this.search + this.hash;
  }
  toString() { return this.href; }
}

export function fetch(url, init) {
  // Only an adapter whose plugins expect a server of their own has one.
  if (globalThis.__hexuUiFetch) return globalThis.__hexuUiFetch(url, init);
  return Promise.reject(new Error("fetch is not available in AOT plugin sandbox"));
}

export const process = { env: {}, platform: "linux", cwd: () => "/" };
