// What every plugin runs on, whichever SDK it was written for: the state of a run, hooks, places,
// requests to the server and actions. docs/reference/plugin-interface.md describes it.

import manifest from "plugin-manifest";

// --- Runtime input state (updated on every paseo_plugin_eval call) ---
export let __hostInput = {};
// What the plugin listens to, by a number that the app sends each event with.
const __subs = {};
export const __hostEffects = [];
// How many of them the host has. A promise can add one once the output is written.
let __sentEffects = 0;
let __hookStore = {};
let __visitedPaths = {};
let __pathStack = [];
let __childCounters = [0];
export let __activePath = "root";
let __hookCursor = 0;
export let __pendingEffects = [];
let __pressCallbacks = {};
export let __inputCallbacks = {};
let __cbSeq = 0;
let __surfaceActions = 0;
// The callbacks of the last runs. A click names the run that it was made in, as a later run may
// have given its id to another button.
const __KEPT_RUNS = 8;
const __DRAWN_ENOUGH = 20;
let __run = 0;
let __runs = [];
// Requests to the daemon that wait for their answer. The IDs start at the time, so that the answer
// to an earlier library never settles a request of this one.
let __callSeq = Date.now();
const __calls = {};
export const __lastAnswers = {};
const __settledSurfaces = {};
export const __commandCallbacks = {};
let __stateChanged = false;
export let __layoutWidths = {};
export let __availWidthStack = [1000];
let __onLayoutSeq = 0;
let __inputCounts = {};
export let __comboboxQueried = {};
let __comboboxDirty = false;

if (typeof globalThis.Intl === "undefined" || !globalThis.Intl || typeof globalThis.Intl.DateTimeFormat !== "function") {
  const __MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  function DateTimeFormat(_locale, opts) {
    const o = opts || {};
    return {
      resolvedOptions() { return { locale: "en-US", timeZone: o.timeZone || "UTC" }; },
      format(d) {
        const dt = d instanceof Date ? d : new Date(d || 0);
        if (o.month === "long") return __MONTHS[dt.getUTCMonth()] || "January";
        return dt.toISOString ? dt.toISOString().slice(0, 16).replace("T", " ") : "";
      },
      formatToParts(d) {
        const dt = d instanceof Date ? d : new Date(d || 0);
        return [
          { type: "year", value: "" + dt.getUTCFullYear() },
          { type: "month", value: "" + (dt.getUTCMonth() + 1) },
          { type: "day", value: "" + dt.getUTCDate() },
          { type: "hour", value: "" + dt.getUTCHours() },
          { type: "minute", value: "" + dt.getUTCMinutes() },
        ];
      },
    };
  }
  function NumberFormat() {
    return { format(n) { return "" + n; } };
  }
  globalThis.Intl = { DateTimeFormat, NumberFormat };
}

export function __flushTimers() {
  if (typeof globalThis.__paseoFlushTimers === "function") {
    globalThis.__paseoFlushTimers();
  }
}

/**
 * A part of the input that is as it was keeps its identity, so that what depends on it is not done
 * again in each run.
 */
function __keepUnchanged(input, before) {
  const versions = input.versions || {};
  const known = before.versions || {};
  const keys = Object.keys(versions);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (known[k] === versions[k] && before[k] !== undefined) input[k] = before[k];
  }
  return input;
}

export function __beginFrame(input) {
  __hostInput = __keepUnchanged(input || {}, __hostInput);
  __hostEffects.splice(0, __sentEffects);
  __sentEffects = 0;
  __comboboxQueried = {};
  __comboboxDirty = false;
  const answers = __hostInput.answers || [];
  for (let i = 0; i < answers.length; i++) {
    if (answers[i].sub !== undefined) {
      __hear(answers[i]);
      continue;
    }
    const call = __calls[answers[i].call];
    if (!call) continue;
    delete __calls[answers[i].call];
    if (typeof answers[i].error === "string") {
      call.reject(new Error(answers[i].error));
      continue;
    }
    __lastAnswers[call.name] = answers[i].output;
    call.resolve(answers[i].output);
  }
  __flushTimers();
  if (__hostInput.event) {
    __lastUncaught = "";
    const ev = __hostInput.event;
    let press = __pressCallbacks;
    let input = __inputCallbacks;
    if (typeof ev.gen === "number" && ev.gen !== __run) {
      const run = __runs.find((r) => r.id === ev.gen);
      press = run ? run.press : {};
      input = run ? run.input : {};
    }
    try {
      if (ev.kind === "press" && ev.id && typeof press[ev.id] === "function") {
        press[ev.id]();
      } else if (ev.kind === "command" && ev.id && typeof __commandCallbacks[ev.id] === "function") {
        __commandCallbacks[ev.id](typeof ev.value === "string" ? ev.value : "");
      } else if (ev.kind === "describe") {
        __answer(ev.call, () => ({ actions: __describeActions() }));
      } else if (ev.kind === "act") {
        __answer(ev.call, () => __act(ev.id, ev.input));
      } else if (ev.kind === "input" && ev.id && typeof input[ev.id] === "function") {
        input[ev.id](typeof ev.value === "string" ? ev.value : "");
      }
    } catch (e) {
      __hostEffects.push({ kind: "toast", message: "Plugin action error: " + e });
    }
  }
  __pressCallbacks = {};
  __inputCallbacks = {};
  __cbSeq = 0;
  __run += 1;
  __runs.push({ id: __run, press: __pressCallbacks, input: __inputCallbacks });
  if (__runs.length > __KEPT_RUNS) __runs.shift();
}

// --- Actions: what the Manager can ask of the plugin ---
const __actionsById = {};
/** What the manifest says about them, by ID: `description`, `effect` and `hidden`. */
const __declared = (manifest && manifest.managerActions) || {};

/**
 * Offers something that the plugin can do. `input` returns its JSON Schema and `run` does it. An
 * action that is not known to only read counts as a change, which the Manager confirms first.
 */
export function __offerAction(id, given) {
  const declared = __declared[id] || {};
  if (declared.hidden) return () => {};
  const action = Object.assign({}, given, {
    description: declared.description || given.description,
    effect: declared.effect || given.effect,
  });
  __actionsById[id] = action;
  return () => {
    if (__actionsById[id] === action) delete __actionsById[id];
  };
}

function __describeActions() {
  const ids = Object.keys(__actionsById).sort();
  const list = [];
  for (let i = 0; i < ids.length; i++) {
    const action = __actionsById[ids[i]];
    list.push({
      id: ids[i],
      title: action.title || ids[i],
      description: action.description || "",
      effect: action.effect === "read" ? "read" : "change",
      input: action.input ? action.input() : { type: "object" },
    });
  }
  return list;
}

function __act(id, input) {
  const action = __actionsById[id];
  if (!action) throw new Error("The plugin has no action " + id);
  return action.run(input === undefined || input === null ? {} : input);
}

/** Tells the app the result of `run`, now or once its promise settles. */
function __answer(call, run) {
  Promise.resolve().then(run).then(
    (output) => { __hostEffects.push({ kind: "answer", call, output: output === undefined ? null : output }); },
    (e) => { __hostEffects.push({ kind: "answer", call, error: (e && e.message) || "" + e }); },
  );
}

/** Asks the daemon. The answer comes with the input of a later run. */
export function __ask(name, effect) {
  return new Promise((resolve, reject) => {
    const call = ++__callSeq;
    __calls[call] = { name, resolve, reject };
    effect.call = call;
    __hostEffects.push(effect);
  });
}

export function __call(name, input) {
  if (!name) return Promise.reject(new Error("The request has no name"));
  return __ask(name, { kind: "rpc", method: name, input: input || {} });
}

/** Listens to the plugin's server code until the returned function is called. */
export function __subscribe(def, input, onEvent, options) {
  const id = ++__callSeq;
  let isLive = null;
  const ready = new Promise((resolve) => { isLive = resolve; });
  __subs[id] = {
    id,
    name: (def && def.name) || "",
    input: input || {},
    onEvent,
    onClosed: options && options.onClosed,
    isLive,
  };
  const release = () => {
    delete __subs[id];
  };
  release.ready = ready;
  release.release = () => {
    release();
    return Promise.resolve();
  };
  return release;
}

export function __subscriptions() {
  const ids = Object.keys(__subs);
  const list = [];
  for (let i = 0; i < ids.length; i++) {
    const sub = __subs[ids[i]];
    list.push({ id: sub.id, name: sub.name, input: sub.input });
  }
  return list;
}

function __hear(news) {
  const sub = __subs[news.sub];
  if (!sub) return;
  try {
    if (news.kind === "live") {
      sub.isLive();
    } else if (news.kind === "event") {
      sub.onEvent(news.event);
      __stateChanged = true;
    } else {
      delete __subs[news.sub];
      if (typeof sub.onClosed === "function") {
        sub.onClosed(typeof news.error === "string" ? { error: new Error(news.error) } : {});
      }
    }
  } catch (e) {
    __hostEffects.push({ kind: "toast", message: "Plugin event error: " + e });
  }
}

let __lastUncaught = "";
/** Shows an error that nothing in the plugin handled. The same one shows again only after an action. */
export function __reportUncaught(error) {
  const message = "Plugin error: " + ((error && error.message) || "" + error);
  if (message === __lastUncaught) return;
  __lastUncaught = message;
  __hostEffects.push({ kind: "toast", variant: "error", message });
}

export function __takeStateChanged() {
  const changed = __stateChanged;
  __stateChanged = false;
  return changed;
}

export function __sendEffects() {
  __sentEffects = __hostEffects.length;
  return __hostEffects;
}

export function __hasUnsentEffects() {
  return __hostEffects.length > __sentEffects;
}

export function __currentRun() {
  return __run;
}

export function __beginSurface(surfaceKey, again, layout) {
  // An action has the same number however many passes its surface needs.
  if (again) __cbSeq = __surfaceActions;
  else __surfaceActions = __cbSeq;
  __visitedPaths = {};
  __pathStack = [surfaceKey];
  __childCounters = [0];
  __activePath = surfaceKey;
  __hookCursor = 0;
  __pendingEffects = [];
  const surfaceLayout = layout || __hostInput.layout;
  const baseW = (surfaceLayout && typeof surfaceLayout.width === "number" && surfaceLayout.width > 0)
    ? surfaceLayout.width
    : 1000;
  __availWidthStack = [baseW];
  __onLayoutSeq = 0;
  __inputCounts = {};
}

/** Names a button for this run, and keeps what it does. */
export function __onPress(run) {
  const id = "p_" + (__cbSeq++);
  __pressCallbacks[id] = run;
  return id;
}

export function __nextLayoutId() {
  return __onLayoutSeq++;
}

/** Draws again before this run ends. */
export function __markChanged() {
  __stateChanged = true;
}

/** Draws again in a run of its own. */
export function __drawAgain() {
  __comboboxDirty = true;
}

/** The name of the next text field of a component. It stays the same, and with it the focus, when the plugin draws again. */
export function __nextInputId() {
  const count = (__inputCounts[__activePath] || 0) + 1;
  __inputCounts[__activePath] = count;
  return "i_" + __activePath + ":" + count;
}

export function __runEffects() {
  if (__pendingEffects.length === 0) return false;
  const list = __pendingEffects;
  __pendingEffects = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    try {
      if (typeof item.slot.cleanup === "function") {
        item.slot.cleanup();
      }
      const res = item.fn();
      item.slot.cleanup = typeof res === "function" ? res : null;
    } catch {}
  }
  return true;
}

export function __endSurface(surfaceKey) {
  const prefix = surfaceKey + "/";
  const keys = Object.keys(__hookStore);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if ((k === surfaceKey || k.indexOf(prefix) === 0) && !__visitedPaths[k]) {
      const hooks = __hookStore[k] || [];
      delete __hookStore[k];
      for (let j = 0; j < hooks.length; j++) {
        const cleanup = hooks[j] && hooks[j].cleanup;
        if (typeof cleanup === "function") {
          try { cleanup(); } catch {}
        }
      }
    }
  }
  // A component that comes back has a new state, and is told its width again.
  const widths = Object.keys(__layoutWidths);
  for (let i = 0; i < widths.length; i++) {
    const path = widths[i].slice(0, widths[i].lastIndexOf(":L"));
    if ((path === surfaceKey || path.indexOf(prefix) === 0) && !__visitedPaths[path]) delete __layoutWidths[widths[i]];
  }
}

// What the items above the message box opened with openPopover, by surface.
const __popovers = {};
let __popoverSeq = 0;

export function __withPopover(surfaceKey, props) {
  return Object.assign({}, props, {
    openPopover(Content) {
      __closePopover(surfaceKey);
      __popovers[surfaceKey] = { Content, key: surfaceKey + ":popover" + (++__popoverSeq) };
      __stateChanged = true;
    },
  });
}

function __closePopover(surfaceKey) {
  const open = __popovers[surfaceKey];
  if (!open) return;
  delete __popovers[surfaceKey];
  __visitedPaths = {};
  __endSurface(open.key);
  __stateChanged = true;
}

/** The open popover of a surface, with what closes it and the action for that. */
export function __openPopover(surfaceKey) {
  const open = __popovers[surfaceKey];
  if (!open) return null;
  const close = () => { if (__popovers[surfaceKey] === open) __closePopover(surfaceKey); };
  return { key: open.key, Content: open.Content, close, closeId: __onPress(close) };
}

/**
 * Whether a screen that is not open keeps its last content instead of being drawn. It is drawn
 * until its first requests are answered, so that it opens with content.
 */
export function __letSleep(surfaceKey, id) {
  const settled = __settledSurfaces[surfaceKey] || 0;
  if (id === __hostInput.openScreen) return false;
  if (settled < __DRAWN_ENOUGH) {
    __settledSurfaces[surfaceKey] = settled + (Object.keys(__calls).length === 0 ? __DRAWN_ENOUGH / 2 : 1);
    return false;
  }
  __visitedPaths = {};
  __endSurface(surfaceKey);
  return true;
}

export function __takeComboboxDirty() {
  if (!__comboboxDirty) return 0;
  __comboboxDirty = false;
  return 1;
}

let __cidSeq = 1;
export function __enterComponent(keyHint, comp) {
  const idx = __childCounters[__childCounters.length - 1]++;
  let cid = "";
  if (comp && (typeof comp === "function" || typeof comp === "object")) {
    if (!comp.__paseoCid) comp.__paseoCid = __cidSeq++;
    cid = "c" + comp.__paseoCid + ":";
  }
  const seg = cid + (keyHint !== undefined && keyHint !== null ? "k:" + keyHint : "i:" + idx);
  const nextPath = __activePath + "/" + seg;
  __pathStack.push(nextPath);
  __childCounters.push(0);
  const prevPath = __activePath;
  const prevCursor = __hookCursor;
  __activePath = nextPath;
  __hookCursor = 0;
  __visitedPaths[nextPath] = true;
  return { prevPath, prevCursor };
}

export function __leaveComponent(saved) {
  __pathStack.pop();
  __childCounters.pop();
  __activePath = saved.prevPath;
  __hookCursor = saved.prevCursor;
}

function __currentHooks() {
  let arr = __hookStore[__activePath];
  if (!arr) {
    arr = [];
    __hookStore[__activePath] = arr;
  }
  __visitedPaths[__activePath] = true;
  return arr;
}

// --- Minimal React hooks (Porffor-safe, persistent across frames) ---
export function useState(initial) {
  const hooks = __currentHooks();
  const idx = __hookCursor++;
  if (hooks.length <= idx) {
    const slot = { value: typeof initial === "function" ? initial() : initial, set: null };
    slot.set = (next) => {
      const value = typeof next === "function" ? next(slot.value) : next;
      if (Object.is(value, slot.value)) return;
      slot.value = value;
      __stateChanged = true;
    };
    hooks.push(slot);
  }
  return [hooks[idx].value, hooks[idx].set];
}
export function useReducer(reducer, initialArg, init) {
  const [val, setVal] = useState(() => (typeof init === "function" ? init(initialArg) : initialArg));
  const latest = useRef(reducer);
  latest.current = reducer;
  const dispatch = useCallback((action) => setVal((prev) => latest.current(prev, action)), []);
  return [val, dispatch];
}
export function useMemo(fn, deps) {
  const hooks = __currentHooks();
  const idx = __hookCursor++;
  if (hooks.length > idx && !__depsChanged(hooks[idx].deps, deps)) return hooks[idx].value;
  const slot = { deps: deps ? deps.slice() : null, value: undefined };
  if (hooks.length <= idx) hooks.push(slot);
  else hooks[idx] = slot;
  try {
    slot.value = fn();
  } catch (e) {
    slot.deps = null;
    throw e;
  }
  return slot.value;
}
export function useCallback(fn, deps) { return useMemo(() => fn, deps); }
function __depsChanged(prev, next) {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}
export function useEffect(fn, deps) {
  const hooks = __currentHooks();
  const idx = __hookCursor++;
  if (hooks.length <= idx) {
    const slot = { deps: deps ? deps.slice() : null, cleanup: null };
    hooks.push(slot);
    if (typeof fn === "function") __pendingEffects.push({ fn, slot });
    return;
  }
  const slot = hooks[idx];
  if (__depsChanged(slot.deps, deps)) {
    slot.deps = deps ? deps.slice() : null;
    if (typeof fn === "function") __pendingEffects.push({ fn, slot });
  }
}
export const useLayoutEffect = useEffect;
export function useRef(initial) {
  const hooks = __currentHooks();
  const idx = __hookCursor++;
  if (hooks.length <= idx) {
    hooks.push({ current: initial });
  }
  return hooks[idx];
}
export function useSyncExternalStore(_subscribe, getSnapshot, _getServerSnapshot) {
  return typeof getSnapshot === "function" ? getSnapshot() : undefined;
}
export function useId() {
  const hooks = __currentHooks();
  const idx = __hookCursor++;
  if (hooks.length <= idx) {
    hooks.push("r_" + __activePath + "_" + idx);
  }
  return hooks[idx];
}
export function useDeferredValue(v) { return v; }
export function useTransition() { return [false, (fn) => { if (typeof fn === "function") fn(); }]; }
export function startTransition(fn) { if (typeof fn === "function") fn(); }
export const useInsertionEffect = useEffect;
export function useImperativeHandle(ref, create) {
  if (ref && typeof create === "function") {
    const val = create();
    if (typeof ref === "function") ref(val);
    else ref.current = val;
  }
}
export function useDebugValue() {}
export function createContext(defaultValue) {
  const ctx = {
    _default: defaultValue,
    _stack: [],
    Provider: null,
  };
  function Provider(props) {
    return { kind: "vstack", children: (props && props.children) || [] };
  }
  Provider.__ctx = ctx;
  ctx.Provider = Provider;
  return ctx;
}
export function useContext(ctx) {
  if (!ctx) return undefined;
  return ctx._stack && ctx._stack.length > 0 ? ctx._stack[ctx._stack.length - 1] : ctx._default;
}
export function Component(props) {
  this.props = props || {};
  this.state = null;
}
Component.prototype.setState = function(next) {
  this.state = typeof next === "function" ? next(this.state, this.props) : Object.assign({}, this.state || {}, next || {});
};
Component.prototype.render = function() { return null; };
export const PureComponent = Component;
export const Children = {
  toArray(c) {
    if (c === null || c === undefined) return [];
    return Array.isArray(c) ? c : [c];
  },
  count(c) { return Children.toArray(c).length; },
  map(c, fn) { return Children.toArray(c).map(fn); },
  forEach(c, fn) { Children.toArray(c).forEach(fn); },
};
export function isValidElement(x) { return !!(x && typeof x === "object" && typeof x.kind === "string"); }
export function cloneElement(el, props) { return Object.assign({}, el || {}, props || {}); }
export function memo(c) { return c; }
export function forwardRef(fn) { return (props) => fn(props, null); }

// --- Places: what the plugin adds to the app, in the order of the app's own lists ---
export const __panels = [];
export const __screens = [];
export const __settingsScreens = [];
export const __themes = [];
export const __badges = [];
export const __chatFooters = [];
export const __sidebarItems = [];
export const __footerIcons = [];
export const __composerItems = [];
export const __attachmentSources = [];

export function useTheme() {
  const hostColors = __hostInput.theme && __hostInput.theme.colors;
  return {
    colors: Object.assign({
      surface0: "#111111",
      surface1: "#1a1a1a",
      surface2: "#242424",
      foreground: "#eeeeee",
      foregroundMuted: "#999999",
      foregroundExtraMuted: "#666666",
      accent: "#60a5fa",
      accentForeground: "#ffffff",
      border: "#333333",
      statusSuccess: "#22c55e",
      statusWarning: "#f59e0b",
      statusDanger: "#ef4444",
    }, hostColors || {}),
  };
}
