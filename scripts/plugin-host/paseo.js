// The adapter for Paseo plugins: the Paseo SDK in terms of runtime.js.
import { jsonSchema } from "./zod.js";
import {
  __ask,
  __attachmentSources,
  __badges,
  __call,
  __chatFooters,
  __commandCallbacks,
  __composerItems,
  __footerIcons,
  __hostEffects,
  __hostInput,
  __lastAnswers,
  __panels,
  __screens,
  __settingsScreens,
  __sidebarItems,
  __markChanged,
  __offerAction,
  __subscribe,
  __themes,
  useEffect,
  useRef,
  useState,
  useTheme,
} from "./runtime.js";
import {
  Platform,
  SidebarRow,
  syncPromise,
  useToast,
} from "./elements.js";

export * from "./runtime.js";
export * from "./elements.js";
export * from "./query.js";
export * from "./zod.js";
export { default } from "./elements.js";

let __localSettings = {};
let __localRevisions = {};
const __settingsSaves = {};

function __unsupported(name) {
  return Promise.reject(new Error(name + " is not available in hexu"));
}

function __openScreen(opts) {
  if (opts && opts.screenId) {
    __hostEffects.push({ kind: "openScreen", screenId: "" + opts.screenId });
  }
}

/** Runs a command. The promise fails with it. */
function __runCommand(run, args) {
  const agents = __hostInput.agents || {};
  const workspaces = __hostInput.workspaces || {};
  return Promise.resolve(run({
    args,
    paseo: usePaseo(),
    rpc: (def, input) => __call(typeof def === "string" ? def : ((def && def.name) || ""), input),
    openScreen: __openScreen,
    agent: agents[__hostInput.agentId] || null,
    workspace: workspaces[__hostInput.workspaceId] || null,
    toast: useToast(),
  }));
}

// --- Minimal @getpaseo/plugin & @getpaseo/plugin/client shims ---
/** `sessions.saved-log` as "Sessions saved log". */
function __readable(name) {
  const words = name.split(/[._-]+/).join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}
export function defineSubscription(def) { return def; }
export function defineRpc(def) {
  const name = (def && def.name) || "";
  if (name) {
    __offerAction(name, {
      title: def.title || __readable(name),
      description: def.description,
      // The summary contract of the Manager only reads.
      effect: name === "manager.summary" ? "read" : undefined,
      input: () => jsonSchema(def.input),
      run: (input) => __call(name, input),
    });
  }
  return def;
}
export function defineAttachmentSource(def) { return def; }
export function defineSettings(def) {
  const id = def && def.id;
  // The app has settings of the device's own only while the plugin runs.
  if (!id || def.scope === "device") return def;
  const read = () => __call("settings." + id + ".read");
  __offerAction("settings." + id + ".read", {
    title: "Read the " + id + " settings",
    effect: "read",
    run: read,
  });
  __offerAction("settings." + id + ".change", {
    title: "Change the " + id + " settings",
    description: "Fields that are left out keep their value.",
    input: () => {
      const schema = Object.assign({}, jsonSchema(def.schema));
      delete schema.required;
      return schema;
    },
    run: (changes) => read().then((now) => __saveSettings(id, false, now.revision, Object.assign({}, now.values, changes)))
      .then((saved) => {
        if (saved) return { saved };
        throw new Error((__settingsSaves[id] && __settingsSaves[id].error) || "The settings were not saved");
      }),
  });
  return def;
}
export function defineTranslations(def) { return def; }
export function settingsRpc(def) {
  const id = typeof def === "string" ? def : ((def && def.id) || "default");
  return {
    read: { name: "settings." + id + ".read" },
    write: { name: "settings." + id + ".write" },
  };
}

export function useWorkspace(workspaceId, selector) {
  const ws = (__hostInput.workspaces && __hostInput.workspaces[workspaceId]) || __hostInput.workspace || null;
  if (!ws) return undefined;
  return typeof selector === "function" ? selector(ws) : ws;
}

export function useAgent(agentId, selector) {
  const agent = (__hostInput.agents && __hostInput.agents[agentId]) || __hostInput.agent || null;
  if (!agent) return undefined;
  return typeof selector === "function" ? selector(agent) : agent;
}

const __CONNECTING = { status: "connecting" };
const __LIVE = { status: "live" };
const __CLOSED = { status: "closed" };
export function useSubscription(def, input, onEvent) {
  const latest = useRef(onEvent);
  latest.current = onEvent;
  const [state, setState] = useState(__CONNECTING);
  const name = (def && def.name) || "";
  useEffect(() => {
    let active = true;
    setState(__CONNECTING);
    const release = __subscribe(def, input, (event) => latest.current(event), {
      onClosed: (closed) => {
        if (active) setState(closed.error ? { status: "error", error: closed.error } : __CLOSED);
      },
    });
    release.ready.then(() => {
      if (active) setState((now) => (now === __CONNECTING ? __LIVE : now));
    });
    return () => {
      active = false;
      release();
    };
  }, [name, JSON.stringify(input || {})]);
  return state;
}

const __rpcs = {};
export function useRpc(def) {
  const name = (def && def.name) || "";
  const data = __lastAnswers[name];
  const invoke = __rpcs[name] || (__rpcs[name] = (input) => __call(name, input));
  invoke.invoke = invoke;
  invoke.status = data !== undefined ? "success" : "idle";
  invoke.data = data;
  invoke.error = null;
  return invoke;
}

let __requestedSettingsIds = {};
function __extractSchemaDefaults(schema) {
  const out = {};
  if (!schema || !schema.shape || typeof schema.shape !== "object") return out;
  const keys = Object.keys(schema.shape);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const field = schema.shape[k];
    if (field && field._hasDefault) {
      out[k] = typeof field._default === "function" ? field._default() : field._default;
    }
  }
  return out;
}
export function useSettings(def) {
  const id = (def && def.id) || "default";
  const hasLocal = Object.prototype.hasOwnProperty.call(__localSettings, id);
  const hasHost = !!(__hostInput.settings && Object.prototype.hasOwnProperty.call(__hostInput.settings, id));
  const rawValues = hasLocal ? __localSettings[id] : (hasHost ? __hostInput.settings[id] : {});
  let values = rawValues && typeof rawValues === "object" ? Object.assign({}, rawValues) : rawValues;
  if (def && def.schema && typeof def.schema.parse === "function") {
    try {
      const parsed = def.schema.parse(values);
      if (parsed && typeof parsed === "object") {
        values = Object.assign({}, parsed, rawValues && typeof rawValues === "object" ? rawValues : {});
      }
    } catch {}
  }
  const rev = Object.prototype.hasOwnProperty.call(__localRevisions, id)
    ? __localRevisions[id]
    : ((__hostInput.settingsRevisions && __hostInput.settingsRevisions[id]) || "1");
  const isDevice = !!(def && def.scope === "device");
  if (!isDevice && !hasLocal && !hasHost && !__requestedSettingsIds[id]) {
    __requestedSettingsIds[id] = true;
    __hostEffects.push({ kind: "rpc", method: "settings." + id + ".read", input: {} });
  }
  const ready = isDevice || hasLocal || hasHost;
  const saves = __settingsSaves[id];
  return {
    status: ready ? "ready" : "loading",
    values,
    revision: rev,
    loading: !ready,
    saving: !!(saves && saves.running > 0),
    saveError: (saves && saves.error) || null,
    reload: () => (isDevice ? Promise.resolve() : __call("settings." + id + ".read").then(() => undefined)),
    save: (nextValues, nextRevision) => __saveSettings(id, isDevice, nextRevision || rev, nextValues),
    setValues: (nextValues) => __saveSettings(id, isDevice, rev, nextValues).then(() => undefined),
  };
}

/** Shows the values at once, and the daemon's again once it has answered. */
function __saveSettings(id, isDevice, revision, values) {
  __localSettings[id] = values;
  __localRevisions[id] = "" + ((parseInt(revision, 10) || 1) + 1);
  if (isDevice) return Promise.resolve(true);
  const saves = __settingsSaves[id] || (__settingsSaves[id] = { running: 0, error: null });
  saves.running += 1;
  saves.error = null;
  const done = (error) => {
    saves.running -= 1;
    saves.error = error;
    __markChanged();
    if (saves.running === 0) {
      delete __localSettings[id];
      delete __localRevisions[id];
    }
    return error === null;
  };
  return __call("settings." + id + ".write", { revision, values }).then(
    (answer) => done(answer && (answer.status === "conflict" || answer.status === "invalid")
      ? answer.error || "Could not save settings" : null),
    (e) => done((e && e.message) || "" + e),
  );
}
export const useSetting = useSettings;
export function useAction() {}
export function useActionHandler() {}
export function useActionScope() {}
export function useShortcut() {}
export function useFileText() { return { status: "idle", text: null, error: null }; }
export function useFileUrl() { return { status: "error", url: null, error: { message: "No file open" } }; }
export function useHostRpc(def) { return useRpc(def); }
export function useIsLocalDaemon() { return true; }
export function useWorkspaceLayout() {
  const w = (__hostInput.layout && typeof __hostInput.layout.width === "number" && __hostInput.layout.width > 0)
    ? __hostInput.layout.width
    : 1280;
  return { compact: !!(w < 640 || (__hostInput.layout && __hostInput.layout.compact)), width: w, height: 820 };
}
const __modalApi = { open: () => {}, close: () => {} };
export function useModal() { return __modalApi; }
function __setPrompt(text) {
  __hostEffects.push({ kind: "setComposerText", text: "" + (text || "") });
}
export function useComposer() {
  const aid = __hostInput.agentId || "";
  const agent = (aid && __hostInput.agents && __hostInput.agents[aid]) || __hostInput.agent || { id: aid, provider: "", metadata: {} };
  return {
    context: aid ? "agent" : "new-workspace",
    prompt: __hostInput.composerText || "",
    setPrompt: __setPrompt,
    attachments: [],
    metadata: (agent && agent.metadata) || {},
    setMetadata: () => __unsupported("setMetadata"),
    agent,
  };
}
const __noHosts = [];
export function useHosts() {
  return __hostInput.hosts || __noHosts;
}
export function usePaseo() {
  if (!__paseoApi) __paseoApi = __createPaseoApi();
  __paseoApi.hosts = useHosts();
  return __paseoApi;
}
let __paseoApi = null;
function __createPaseoApi() {
  return {
    hosts: __noHosts,
    agents: {
      list: () => {
        const map = __hostInput.agents || {};
        const keys = Object.keys(map);
        const entries = [];
        for (let i = 0; i < keys.length; i++) entries.push({ agent: map[keys[i]] });
        return syncPromise({
          entries,
          pageInfo: { hasMore: false, nextCursor: null },
          subscription: { subscribe: () => () => {} },
        });
      },
      ref: (id) => ({
        reload: () => __ask("agents.reload", { kind: "reloadAgent", agentId: "" + id }),
        archive: () => {
          __hostEffects.push({ kind: "archiveAgent", agentId: "" + id });
          return syncPromise(undefined);
        },
        send: (message) => {
          const text = typeof message === "string" ? message : message && message.text;
          if (typeof text !== "string") return __unsupported("Sending this message");
          return __ask("agents.send", { kind: "sendMessage", agentId: "" + id, text });
        },
        setMetadata: () => __unsupported("setMetadata"),
      }),
    },
    workspaces: {
      list: () => {
        const map = __hostInput.workspaces || {};
        const keys = Object.keys(map);
        const entries = [];
        for (let i = 0; i < keys.length; i++) entries.push(map[keys[i]]);
        return syncPromise({ entries, pageInfo: { hasMore: false, nextCursor: null } });
      },
      archive: (id) => {
        __hostEffects.push({ kind: "archiveWorkspace", workspaceId: "" + id });
        return syncPromise(undefined);
      },
    },
    projects: {
      list: () => syncPromise({ projects: __hostInput.projects || [] }),
    },
    providers: {
      snapshot: () => syncPromise({ providers: __hostInput.providers || [] }),
    },
    observeEvents: () => ({
      subscribe: () => () => {},
    }),
  };
}
export const __commands = [];
function __commandAction(command, run) {
  return {
    title: command.title,
    input: () => ({ type: "object", properties: { args: { type: "string", description: command.hint || undefined } } }),
    run: (input) => __runCommand(run, typeof input.args === "string" ? input.args : "").then(() => null),
  };
}
function __addCommand(def, id, title, run) {
  const command = {
    id,
    title: typeof title === "string" ? title : "",
    context: def.context || "global",
    hint: typeof def.argumentHint === "string" ? def.argumentHint : "",
  };
  if (typeof def.action === "string" && typeof run !== "function") command.action = def.action;
  __commands.push(command);
  const callback = (args) => {
    __runCommand(run, args).then(undefined, (e) => {
      __hostEffects.push({ kind: "toast", message: (e && e.message) || "" + e });
    });
  };
  let withdraw = null;
  if (typeof run === "function") {
    __commandCallbacks[id] = callback;
    withdraw = __offerAction(id, __commandAction(command, run));
  }
  return () => {
    const at = __commands.indexOf(command);
    if (at < 0) return;
    __commands.splice(at, 1);
    if (withdraw) withdraw();
    if (__commandCallbacks[id] === callback) delete __commandCallbacks[id];
  };
}
const __actions = {};
/**
 * The commands as the app lists them. An item for an action has the title of the action and runs it.
 * An action without an item is listed itself, as the app has no keys for it. One without a run function needs
 * a handler of an open page, which the app does not have.
 */
export function listCommands() {
  const list = [];
  const itemOf = {};
  for (let i = 0; i < __commands.length; i++) {
    const command = __commands[i];
    if (!command.action) {
      list.push(command);
      continue;
    }
    itemOf[command.action] = true;
    const action = __actions[command.action];
    if (!action || typeof action.run !== "function") continue;
    __commandCallbacks[command.id] = (args) => __runCommand(action.run, args);
    list.push(Object.assign({}, command, { title: command.title || __commandTitle(action.title), context: action.context || "global" }));
  }
  const ids = Object.keys(__actions);
  for (let i = 0; i < ids.length; i++) {
    const action = __actions[ids[i]];
    if (itemOf[ids[i]] || typeof action.run !== "function") continue;
    __commandCallbacks[action.id] = (args) => __runCommand(action.run, args);
    list.push({ id: action.id, title: __commandTitle(action.title), context: action.context || "global", hint: "" });
  }
  return list;
}
function __commandTitle(title) {
  return typeof title === "string" ? title : "";
}

export function createPluginContext() {
  const noop = () => () => {};
  return {
    paseo: usePaseo(),
    openScreen: __openScreen,
    rpc: (def, input) => __call(typeof def === "string" ? def : ((def && def.name) || ""), input),
    addScreen(def) { __screens.push(def); return () => {}; },
    registerScreen(def) { __screens.push(def); return () => {}; },
    addWorkspacePanel(def) { __panels.push(def); return () => {}; },
    addFilePanel() { return () => {}; },
    addSettingsScreen(def) { __settingsScreens.push(def); return () => {}; },
    addTheme(def) { __themes.push(def); return () => {}; },
    addCommandCenterItem: (def) => __addCommand(def, def.id, def.title, def.onSelect),
    addAction(def) {
      __actions[def.id] = def;
      return () => { if (__actions[def.id] === def) delete __actions[def.id]; };
    },
    addKeybinding: noop,
    addSlashCommand: (def) => __addCommand(def, "/" + (def.name || def.id), def.description, def.onSubmit),
    addWorkspaceRowBadgeItem(def) { __badges.push(def); return () => {}; },
    addChatFooterItem(def) { __chatFooters.push(def); return () => {}; },
    addSidebarItem(def) {
      if (def) {
        __sidebarItems.push({
          id: def.id || "item",
          title: def.title || "",
          icon: def.icon || "",
          Component: () => SidebarRow({ icon: def.icon, title: def.title }),
        });
      }
      return () => {};
    },
    addSidebarHeaderItem(def) { __sidebarItems.push(def); return () => {}; },
    addSidebarFooterIcon(def) {
      __footerIcons.push(def);
      return () => {
        const at = __footerIcons.indexOf(def);
        if (at >= 0) __footerIcons.splice(at, 1);
      };
    },
    addSidebarFooterItem(def) { __sidebarItems.push(def); return () => {}; },
    addComposerItem(def) { __composerItems.push(def); return () => {}; },
    addComposerPillItem(def) { __composerItems.push(def); return () => {}; },
    addAttachmentSource(def) { __attachmentSources.push({ id: (def && def.id) || "source", name: (def && (def.title || def.name || def.label || def.id)) || "Source" }); return () => {}; },
    addTimelineTransformer: noop,
    addTimelineRenderer: noop,
    addComposerPill(def) { __composerItems.push(def); return () => {}; },
    addHeaderButton() { return { remove() {}, update() {} }; },
    addWorkspaceHeaderButton() { return { remove() {}, update() {} }; },
    subscribe: __subscribe,
    onSettingsChange: noop,
  };
}

/** What the component of each place is given. */
export function surfaceProps(parsedInput) {
  return {
    workspaceId: parsedInput.workspaceId || "ws_1",
    agentId: parsedInput.agentId || "ag_1",
    params: parsedInput.params || {},
    theme: useTheme(),
    host: parsedInput.host || { id: "local", label: "Local Daemon", status: "online" },
    layout: { compact: !!(parsedInput.layout && parsedInput.layout.compact), platform: Platform.OS },
    currentScreen: parsedInput.currentScreen || null,
    openScreen(opts) {
      if (opts && opts.screenId) {
        __hostEffects.push({ kind: "openScreen", screenId: "" + opts.screenId });
      }
    },
    openSettings() {
      const settings = __settingsScreens[0];
      if (settings) __hostEffects.push({ kind: "openScreen", screenId: "" + settings.id });
    },
    // Not part of the Paseo SDK, whose navigation prop also promises actions that the app lacks.
    openBrowser(url, options) {
      const effect = { kind: "openBrowser", url: "" + (url || "") };
      if (options && options.profileDir) effect.profileDir = "" + options.profileDir;
      if (options && options.profileLabel) effect.profileLabel = "" + options.profileLabel;
      __hostEffects.push(effect);
    },
    close() {},
  };
}
