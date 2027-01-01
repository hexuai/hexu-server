// The adapter for plugins that are written for hexu-ui itself. They import it as "hexu/plugin", and
// hexu.d.ts describes it.
import {
  __call,
  __commandCallbacks,
  __composerItems,
  __hostEffects,
  __hostInput,
  __offerAction,
  __screens,
  __settingsScreens,
  useTheme,
} from "./runtime.js";
import { Pressable, Switch as Toggle, Text as Words, TextInput, View, h } from "./elements.js";

export { useState, useEffect, useMemo, useRef, useTheme } from "./runtime.js";
export { Divider, Icon, Select } from "./elements.js";

const commands = [];

const box = (direction) => (props) => h(View, {
  style: Object.assign({ flexDirection: direction, gap: 8, alignItems: direction === "row" ? "center" : undefined }, props.style),
}, props.children);
export const Column = box("column");
export const Row = box("row");
export function Text(props) {
  return h(Words, { muted: props.muted, bold: props.bold, style: props.style }, props.children);
}
export function Button(props) {
  return h(Pressable, { label: props.label, disabled: props.disabled, onPress: () => settle(props.onPress()) });
}
export function TextField(props) {
  return h(TextInput, { value: props.value, placeholder: props.placeholder, multiline: props.multiline, onChangeText: props.onChange });
}
export function Switch(props) {
  return h(Toggle, { value: props.value, label: props.label, disabled: props.disabled, onValueChange: props.onChange });
}
/** A chip in the row of the message box. */
export function Chip(props) {
  return h(Pressable, { onPress: () => settle(props.onPress()), accessibilityLabel: props.tip }, h(Words, null, props.label));
}

export function toast(message) { __hostEffects.push({ kind: "toast", message: "" + message }); }
export function openPage(id) { __hostEffects.push({ kind: "openScreen", screenId: "" + id }); }
export function openUrl(url) { __hostEffects.push({ kind: "openBrowser", url: "" + url }); }
/** Asks the server half of the plugin. */
export function request(name, input) { return __call(name, input); }

/** Shows the error of a click that nothing else shows. */
function settle(result) {
  if (result && typeof result.then === "function") result.then(undefined, (e) => toast((e && e.message) || "" + e));
}

export function createPluginContext() {
  return {
    page(def) { __screens.push(def); },
    settingsPage(def) { __settingsScreens.push(def); },
    messageBoxItem(def) { __composerItems.push(def); },
    action(def) {
      __offerAction(def.id, { title: def.title, description: def.description, effect: def.effect, input: () => def.input || { type: "object" }, run: def.run });
      if (!def.slash) return;
      const id = "/" + def.slash;
      commands.push({ id, title: def.title, context: "global", hint: "" });
      __commandCallbacks[id] = () => {
        settle(Promise.resolve().then(() => def.run({})));
      };
    },
  };
}
export function listCommands() { return commands; }
export function surfaceProps() {
  return { theme: useTheme(), workspaceId: __hostInput.workspaceId || null, agentId: __hostInput.agentId || null };
}
