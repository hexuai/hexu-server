// The adapter for the browser half of a DeepSeek Harness (DSH) plugin. Such a plugin is React with
// HTML tags and a stylesheet. It hands itself to `window.__ModuleLoader__` and gets a context.
//
// The host half of DSH does not run here. Its routes and settings are requests to the server half
// that the plugin has for Paseo: `dsh.fetch`, `dsh.settings.read` and `dsh.settings.mutate`.
import manifest from "plugin-manifest";
import {
  __call,
  __composerItems,
  __markChanged,
  __offerAction,
  __screens,
  __settingsScreens,
  useTheme,
} from "./runtime.js";
import { Fragment, React as BaseReact, h, jsx } from "./elements.js";

const messageOf = (e) => (e && e.message) || "" + e;

// --- Stylesheet: rules with one class, and one attribute at most ---
const rules = {};
const TOKENS = {
  "label-primary": "foreground",
  "label-secondary": "foregroundMuted",
  "label-tertiary": "foregroundExtraMuted",
  "label-error": "statusDanger",
  "bg-layer-4": "surface2",
  "border-l2": "border",
};
const SIZES = { "font-size": "fontSize", gap: "gap", "border-radius": "borderRadius" };
const NAMES = { color: "color", background: "backgroundColor", "background-color": "backgroundColor", "font-weight": "fontWeight" };

function addCss(text) {
  const parts = ("" + text).split("}");
  for (let i = 0; i < parts.length; i++) {
    const at = parts[i].indexOf("{");
    if (at < 0) continue;
    const selector = parts[i].slice(0, at).trim();
    if (selector[0] !== "." || selector.indexOf(":") > 0 || selector.indexOf(" ") > 0) continue;
    const style = {};
    const lines = parts[i].slice(at + 1).split(";");
    for (let j = 0; j < lines.length; j++) {
      const colon = lines[j].indexOf(":");
      if (colon < 0) continue;
      const name = lines[j].slice(0, colon).trim();
      const value = lines[j].slice(colon + 1).trim();
      if (SIZES[name]) {
        if (value.endsWith("px")) style[SIZES[name]] = parseFloat(value);
      } else if (NAMES[name]) style[NAMES[name]] = value;
      else if (name === "display" && value.indexOf("flex") >= 0) style.flexDirection = style.flexDirection || "row";
      else if (name === "flex-direction") style.flexDirection = value;
    }
    rules[selector.slice(1)] = Object.assign(rules[selector.slice(1)] || {}, style);
  }
}

function styleOf(props) {
  if (!props.className) return props.style;
  const colors = useTheme().colors;
  const out = {};
  const add = (style) => {
    const keys = Object.keys(style || {});
    for (let i = 0; i < keys.length; i++) {
      let value = style[keys[i]];
      if (typeof value === "string" && value.startsWith("var(")) value = colors[TOKENS[value.slice(16, value.length - 1)]];
      if (value !== undefined && value !== "none") out[keys[i]] = value;
    }
  };
  const names = ("" + props.className).split(" ");
  const data = Object.keys(props).filter((key) => key.startsWith("data-"));
  for (let i = 0; i < names.length; i++) {
    add(rules[names[i]]);
    for (let j = 0; j < data.length; j++) add(rules[names[i] + "[" + data[j] + '="' + props[data[j]] + '"]']);
  }
  add(props.style);
  return out;
}

// --- React with HTML tags ---
/** Gives an HTML tag the props that the elements of hexu-ui know. */
function toProps(tag, given) {
  const props = Object.assign({}, given);
  const style = styleOf(props);
  if (style) props.style = style;
  if (props["aria-label"] || props.title) props.accessibilityLabel = props["aria-label"] || props.title;
  if (tag === "input" || tag === "textarea") {
    props.editable = !props.disabled;
    const change = props.onChange;
    if (change) props.onChangeText = (value) => change({ target: { value }, currentTarget: { value } });
  } else if (props.onClick) {
    const click = props.onClick;
    props.onPress = () => click({ preventDefault() {}, stopPropagation() {} });
  }
  return props;
}
const React = Object.assign({}, BaseReact, {
  createElement: (tag, props, ...children) => h(tag, typeof tag === "string" ? toProps(tag, props || {}) : props, ...children),
});
const dshJsx = (tag, props, key) => jsx(tag, typeof tag === "string" ? toProps(tag, props || {}) : props, key);
const modules = {
  react: React,
  "react/jsx-runtime": { jsx: dshJsx, jsxs: dshJsx, Fragment },
};
function requireModule(name) {
  if (!modules[name]) throw new Error("This plugin needs " + name + ", which hexu does not have");
  return modules[name];
}

// --- What the page has ---
let loaded = null;
export const window = { __ModuleLoader__: { load(module) { loaded = module; } } };
const addStyle = (node) => { addCss(node.textContent); };
export const document = {
  visibilityState: "visible",
  addEventListener() {},
  removeEventListener() {},
  createElement: () => ({ textContent: "", setAttribute() {}, remove() {} }),
  head: { append: addStyle, appendChild: addStyle },
};
globalThis.__hexuUiFetch = (url, init) => __call("dsh.fetch", {
  url: "" + url,
  method: (init && init.method) || "GET",
  body: init && typeof init.body === "string" ? init.body : null,
}).then((answer) => ({
  ok: answer.status >= 200 && answer.status < 300,
  status: answer.status,
  json: () => Promise.resolve(answer.json),
  text: () => Promise.resolve(JSON.stringify(answer.json)),
}));

// A route shows nowhere in the code of the plugin, so the manifest says which ones are actions.
function offerRoutes() {
  const declared = (manifest && manifest.managerActions) || {};
  const ids = Object.keys(declared);
  for (let i = 0; i < ids.length; i++) {
    const { route, title, input } = declared[ids[i]];
    if (typeof route !== "string") continue;
    const [method, url] = route.split(" ");
    __offerAction(ids[i], {
      title,
      input: input && (() => input),
      run: (given) => globalThis.__hexuUiFetch(url, { method, body: method === "GET" ? undefined : JSON.stringify(given) })
        .then((response) => {
          if (!response.ok) throw new Error("The plugin's server answered " + response.status);
          return response.json();
        }),
    });
  }
}

// --- The context ---
const texts = {};
function translate(namespace, key, values) {
  let text = (texts[namespace] || {})[key] || key;
  const names = Object.keys(values || {});
  for (let i = 0; i < names.length; i++) text = text.split("{" + names[i] + "}").join("" + values[names[i]]);
  return text;
}

const forms = {};
/** The settings of one namespace, as `useSyncExternalStore` reads them. */
function configForm(id) {
  if (forms[id]) return forms[id];
  let snapshot = { status: "loading", writable: false };
  const take = (answer) => {
    snapshot = Object.assign({ user: {}, base: {}, writable: true }, answer, { status: "ready" });
    __markChanged();
    return snapshot;
  };
  const read = () => __call("dsh.settings.read", { id }).then(take);
  const mutate = (ops) => __call("dsh.settings.mutate", { id, ops }).then((answer) => { take(answer); return true; });
  read().then(undefined, (e) => {
    snapshot = { status: "error", writable: false, error: messageOf(e) };
    __markChanged();
  });
  __offerAction("settings." + id + ".read", {
    title: "Read the " + id + " settings",
    effect: "read",
    run: () => read().then((now) => now.value),
  });
  __offerAction("settings." + id + ".change", {
    title: "Change the " + id + " settings",
    description: "Fields that are left out keep their value.",
    run: (changes) => mutate(Object.keys(changes).map((key) => ({ op: "set", path: [key], value: changes[key] }))),
  });
  return (forms[id] = {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    mutate,
    set: (path, value) => mutate([{ op: "set", path, value }]),
    unset: (path) => mutate([{ op: "unset", path }]),
  });
}

// The slots that hexu-ui has a place for.
const labels = {};
const sessionProps = () => ({ useProjection: () => undefined });
const place = (list, id, title, Component, props) => {
  list.push({ id, title, icon: "Puzzle", Component: () => h(Component, props()) });
};
const slots = {
  "conversation.composer.dock": (entry, C) => place(__composerItems, entry.id, "", C, sessionProps),
  // hexu-ui makes a row for each page itself, and takes only its name from here.
  "sidebar.panellist": (entry) => { labels[entry.id] = entry.label; },
  main: (entry, C) => place(__screens, entry.key, () => {
    const label = labels[entry.key];
    return typeof label === "function" ? label() : label || entry.key;
  }, C, sessionProps),
  "plugins.row.config": (entry, C) => place(__settingsScreens, entry.key, "Settings", C, () => ({ view: "page" })),
};

const context = {
  effect(run) { run(); return () => {}; },
  locale: {
    register(namespace, languages) { texts[namespace] = languages.en; return () => {}; },
    bind: (namespace) => (key, values) => translate(namespace, key, values),
    getSnapshot: () => ({ active: "en" }),
    subscribe: () => () => {},
  },
  configForms: { get: configForm },
  slots: {
    inject(name, run) { if (slots[name]) run(); return () => {}; },
    register(entry, Component) { if (slots[entry.name]) slots[entry.name](entry, Component); return () => {}; },
  },
};

export default function contribute() {
  if (!loaded) throw new Error("The plugin did not call window.__ModuleLoader__.load");
  const plugin = loaded.factory(requireModule);
  const needs = plugin.inject || [];
  for (let i = 0; i < needs.length; i++) {
    if (!context[needs[i]]) throw new Error("This plugin needs " + needs[i] + ", which hexu does not have");
  }
  plugin.apply(context);
  offerRoutes();
  if (__screens.length + __settingsScreens.length + __composerItems.length === 0) {
    throw new Error("hexu has no place for what this plugin shows");
  }
}
export const createPluginContext = () => ({});
export const listCommands = () => [];
export const surfaceProps = () => ({});
