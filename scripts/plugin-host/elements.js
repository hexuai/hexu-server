import {
  Children,
  Component,
  PureComponent,
  __activePath,
  __availWidthStack,
  __drawAgain,
  __comboboxQueried,
  __enterComponent,
  __hostEffects,
  __hostInput,
  __inputCallbacks,
  __layoutWidths,
  __leaveComponent,
  __nextInputId,
  __nextLayoutId,
  __onPress,
  __pendingEffects,
  cloneElement,
  createContext,
  forwardRef,
  isValidElement,
  memo,
  startTransition,
  useCallback,
  useContext,
  useDebugValue,
  useDeferredValue,
  useEffect,
  useId,
  useImperativeHandle,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  useTheme,
  useTransition,
} from "./runtime.js";

let __comboboxCache = {};
export const createElement = h;

// --- React Native style flattener ---
function mergeStyleInto(out, s) {
  if (!s) return;
  if (typeof s === "function") {
    try { s = s({ pressed: false, hovered: false, focused: false }); } catch { return; }
    if (!s) return;
  }
  if (Array.isArray(s)) {
    for (let i = 0; i < s.length; i++) mergeStyleInto(out, s[i]);
    return;
  }
  if (typeof s !== "object") return;
  if (s.flexDirection !== undefined) out.flexDirection = s.flexDirection;
  if (typeof s.flex === "number") out.flex = s.flex;
  if (typeof s.flexGrow === "number") out.flexGrow = s.flexGrow;
  if (typeof s.flexShrink === "number") out.flexShrink = s.flexShrink;
  if (s.flexWrap !== undefined) out.flexWrap = s.flexWrap;
  if (s.alignItems !== undefined) out.alignItems = s.alignItems;
  if (typeof s.alignSelf === "string") out.alignSelf = s.alignSelf;
  if (s.justifyContent !== undefined) out.justifyContent = s.justifyContent;
  if (s.display === "none") out.hidden = true;
  else if (s.display !== undefined) out.hidden = false;
  if (s.position === "absolute") out.absolute = true;
  else if (s.position !== undefined) out.absolute = false;
  if (typeof s.top === "number") out.top = s.top;
  if (typeof s.bottom === "number") out.bottom = s.bottom;
  if (typeof s.left === "number") out.left = s.left;
  if (typeof s.left === "string" && s.left.length > 1 && s.left[s.left.length - 1] === "%") {
    const pct = parseFloat(s.left);
    if (isFinite(pct)) out.leftPercent = pct;
  }
  if (typeof s.right === "number") out.right = s.right;
  if (s.overflow === "hidden") out.overflowHidden = true;
  if (typeof s.gap === "number") out.gap = s.gap;
  if (typeof s.rowGap === "number") out.rowGap = s.rowGap;
  if (typeof s.columnGap === "number") out.columnGap = s.columnGap;
  if (typeof s.padding === "number") {
    out.paddingTop = s.padding;
    out.paddingBottom = s.padding;
    out.paddingLeft = s.padding;
    out.paddingRight = s.padding;
  }
  if (typeof s.paddingHorizontal === "number") {
    out.paddingLeft = s.paddingHorizontal;
    out.paddingRight = s.paddingHorizontal;
  }
  if (typeof s.paddingVertical === "number") {
    out.paddingTop = s.paddingVertical;
    out.paddingBottom = s.paddingVertical;
  }
  if (typeof s.paddingTop === "number") out.paddingTop = s.paddingTop;
  if (typeof s.paddingBottom === "number") out.paddingBottom = s.paddingBottom;
  if (typeof s.paddingLeft === "number") out.paddingLeft = s.paddingLeft;
  if (typeof s.paddingRight === "number") out.paddingRight = s.paddingRight;
  if (typeof s.margin === "number") {
    out.marginTop = s.margin;
    out.marginBottom = s.margin;
    out.marginLeft = s.margin;
    out.marginRight = s.margin;
  }
  if (typeof s.marginHorizontal === "number") {
    out.marginLeft = s.marginHorizontal;
    out.marginRight = s.marginHorizontal;
  }
  if (typeof s.marginVertical === "number") {
    out.marginTop = s.marginVertical;
    out.marginBottom = s.marginVertical;
  }
  if (typeof s.marginTop === "number") out.marginTop = s.marginTop;
  if (s.marginTop === "auto") out.marginTopAuto = true;
  if (typeof s.marginBottom === "number") out.marginBottom = s.marginBottom;
  if (typeof s.marginLeft === "number") out.marginLeft = s.marginLeft;
  if (s.marginLeft === "auto") out.marginLeftAuto = true;
  if (typeof s.marginRight === "number") out.marginRight = s.marginRight;
  if (typeof s.width === "number") out.width = s.width;
  if (typeof s.width === "string" && s.width.length > 1 && s.width[s.width.length - 1] === "%") {
    const pct = parseFloat(s.width);
    if (isFinite(pct)) out.widthPercent = pct;
  }
  if (typeof s.height === "number") out.height = s.height;
  if (typeof s.minHeight === "number") out.minHeight = s.minHeight;
  if (typeof s.maxWidth === "number") out.maxWidth = s.maxWidth;
  if (typeof s.backgroundColor === "string") out.backgroundColor = s.backgroundColor;
  if (typeof s.borderColor === "string") out.borderColor = s.borderColor;
  if (typeof s.borderTopColor === "string") out.borderTopColor = s.borderTopColor;
  if (typeof s.borderBottomColor === "string") out.borderBottomColor = s.borderBottomColor;
  if (typeof s.borderWidth === "number") out.borderWidth = s.borderWidth;
  if (typeof s.borderTopWidth === "number") out.borderTopWidth = s.borderTopWidth;
  if (typeof s.borderBottomWidth === "number") out.borderBottomWidth = s.borderBottomWidth;
  if (typeof s.borderRadius === "number") out.borderRadius = s.borderRadius;
  if (typeof s.borderTopLeftRadius === "number") out.borderTopLeftRadius = s.borderTopLeftRadius;
  if (typeof s.borderTopRightRadius === "number") out.borderTopRightRadius = s.borderTopRightRadius;
  if (typeof s.borderBottomLeftRadius === "number") out.borderBottomLeftRadius = s.borderBottomLeftRadius;
  if (typeof s.borderBottomRightRadius === "number") out.borderBottomRightRadius = s.borderBottomRightRadius;
  if (typeof s.opacity === "number") out.opacity = s.opacity;
  if (typeof s.color === "string") out.color = s.color;
  if (typeof s.fontSize === "number") out.fontSize = s.fontSize;
  if (typeof s.lineHeight === "number") out.lineHeight = s.lineHeight;
  if (s.fontWeight !== undefined) out.fontWeight = "" + s.fontWeight;
  if (typeof s.textAlign === "string") out.textAlign = s.textAlign;
  if (typeof s.fontFamily === "string" && (s.fontFamily.indexOf("mono") >= 0 || s.fontFamily.indexOf("Mono") >= 0 || s.fontFamily.indexOf("Menlo") >= 0 || s.fontFamily.indexOf("Courier") >= 0)) {
    out.mono = true;
  }
}

function flattenStyle(style) {
  if (!style) return undefined;
  const out = {};
  mergeStyleInto(out, style);
  const keys = Object.keys(out);
  return keys.length > 0 ? out : undefined;
}

// --- Minimal JSX / Lazy Element Tree (top-down render so Context.Provider & hooks match real React) ---
export function h(tag, props, ...children) {
  return {
    __el: true,
    tag,
    props: props || {},
    key: props && props.key !== undefined ? props.key : undefined,
    children,
  };
}

export function jsx(tag, props, key) {
  const kids = props && props.children !== undefined
    ? (Array.isArray(props.children) ? props.children : [props.children])
    : [];
  const p = key !== undefined ? Object.assign({}, props || {}, { key }) : (props || {});
  return {
    __el: true,
    tag,
    props: p,
    key: p.key !== undefined ? p.key : undefined,
    children: kids,
  };
}
export const jsxs = jsx;
export const jsxDEV = jsx;

function resolveChildren(rawChildren) {
  const flat = [];
  if (!Array.isArray(rawChildren)) return flat;
  for (let i = 0; i < rawChildren.length; i++) {
    const c = rawChildren[i];
    if (c === null || c === undefined || c === false || c === true) continue;
    if (Array.isArray(c)) {
      const sub = resolveChildren(c);
      for (let j = 0; j < sub.length; j++) flat.push(sub[j]);
    } else if (typeof c === "string" || typeof c === "number") {
      flat.push({ kind: "text", text: "" + c });
    } else if (typeof c === "function") {
      let renderedFn = null;
      try { renderedFn = c({ pressed: false, hovered: false, focused: false }); } catch {}
      if (renderedFn !== null && renderedFn !== undefined && renderedFn !== false && renderedFn !== true) {
        const sub = resolveChildren([renderedFn]);
        for (let j = 0; j < sub.length; j++) flat.push(sub[j]);
      }
    } else if (c && c.__el) {
      const rendered = __renderElement(c);
      if (rendered !== null && rendered !== undefined && rendered !== false && rendered !== true) {
        if (Array.isArray(rendered)) {
          for (let j = 0; j < rendered.length; j++) {
            if (rendered[j]) flat.push(rendered[j]);
          }
        } else {
          flat.push(rendered);
        }
      }
    } else if (typeof c === "object") {
      flat.push(c);
    }
  }
  return flat;
}

export function __renderElement(node) {
  if (node === null || node === undefined || node === false || node === true) return null;
  if (typeof node === "string" || typeof node === "number") return { kind: "text", text: "" + node };
  if (Array.isArray(node)) return { kind: "vstack", children: resolveChildren(node) };
  if (!node.__el) return node;

  const tag = node.tag;
  const props = node.props || {};

  // Context.Provider: push value BEFORE resolving children!
  if (typeof tag === "function" && tag.__ctx) {
    const ctx = tag.__ctx;
    ctx._stack.push(props.value);
    try {
      const kids = resolveChildren(node.children);
      return kids.length === 1 ? kids[0] : { kind: "vstack", children: kids };
    } finally {
      ctx._stack.pop();
    }
  }

  // Primitive components that expect resolved UI-node children (View, Pressable, Text, etc.)
  if (typeof tag === "function" && tag.__primitive) {
    const preStyle = (tag === View || tag === ScrollView)
      ? flattenStyle(props && (props.contentContainerStyle || props.style))
      : undefined;
    let pushedWidth = false;
    if (preStyle) {
      const curW = __availWidthStack[__availWidthStack.length - 1] || 1000;
      let nextW = curW;
      if (typeof preStyle.maxWidth === "number" && preStyle.maxWidth < nextW) nextW = preStyle.maxWidth;
      if (typeof preStyle.width === "number" && preStyle.width < nextW) nextW = preStyle.width;
      if (tag === View) {
        const padX = (preStyle.paddingLeft || 0) + (preStyle.paddingRight || 0);
        if (padX > 0 && nextW - padX > 80) nextW -= padX;
      }
      if (nextW !== curW) {
        __availWidthStack.push(nextW);
        pushedWidth = true;
      }
    }
    try {
      const kids = resolveChildren(node.children);
      return tag(Object.assign({}, props, { children: kids }));
    } finally {
      if (pushedWidth) __availWidthStack.pop();
    }
  }

  // User React component (function or class): pass lazy children so the component controls mounting!
  if (typeof tag === "function") {
    const saved = __enterComponent(node.key, tag);
    try {
      const childProp = node.children.length === 0 ? props.children : (node.children.length === 1 ? node.children[0] : node.children);
      const merged = Object.assign({}, props, { children: childProp });
      let out;
      if (tag.prototype && typeof tag.prototype.render === "function") {
        const inst = new tag(merged);
        out = inst.render();
      } else {
        out = tag(merged);
      }
      return __renderElement(out);
    } finally {
      __leaveComponent(saved);
    }
  }

  // Map raw HTML tags (e.g. from React Native Web plugins like better-paseo) to valid PluginUiNode kinds.
  const tagName = typeof tag === "string" ? tag.toLowerCase() : "";
  const kids = resolveChildren(node.children);
  if (tagName === "hr") return { kind: "divider" };
  if (tagName === "input" || tagName === "textarea") {
    return TextInput(Object.assign({}, props, { multiline: tagName === "textarea" || !!(props && props.multiline) }));
  }
  if (tagName === "button") {
    return Pressable(Object.assign({}, props, { onPress: (props && (props.onPress || props.onClick)), children: kids }));
  }
  if (
    tagName === "span" || tagName === "code" || tagName === "pre" ||
    tagName === "strong" || tagName === "b" || tagName === "em" || tagName === "i" ||
    tagName === "p" || tagName === "a" || tagName === "label" ||
    tagName === "h1" || tagName === "h2" || tagName === "h3" || tagName === "h4" || tagName === "h5" || tagName === "h6"
  ) {
    const extraStyle = {};
    if (tagName === "code" || tagName === "pre") extraStyle.fontFamily = "monospace";
    if (tagName === "strong" || tagName === "b" || tagName === "h1" || tagName === "h2" || tagName === "h3" || tagName === "h4") {
      extraStyle.fontWeight = "600";
    }
    const mergedStyle = Object.keys(extraStyle).length > 0 ? [extraStyle, props && props.style] : (props && props.style);
    return Text(Object.assign({}, props, { style: mergedStyle, children: kids }));
  }
  return View(Object.assign({}, props, { children: kids }));
}

export function Fragment(props) {
  const kids = (props && props.children) || [];
  return kids.length === 1 ? kids[0] : kids;
}
Fragment.__primitive = true;

function displayString(v) {
  if (v === null || v === undefined || typeof v === "boolean") return "";
  if (typeof v === "string") return v;
  if (typeof v === "number") return "" + v;
  if (typeof v === "object") {
    if (typeof v.label === "string") return v.label;
    if (typeof v.title === "string") return v.title;
    if (typeof v.name === "string") return v.name;
    if (typeof v.text === "string") return v.text;
    if (typeof v.id === "string") return v.id;
    return "";
  }
  return "";
}

function extractText(children) {
  let out = "";
  if (!Array.isArray(children)) return out;
  for (let i = 0; i < children.length; i++) {
    const c = children[i];
    if (!c) continue;
    if (typeof c === "string" || typeof c === "number") out += "" + c;
    else if (typeof c.text === "string") out += c.text;
    else if (Array.isArray(c.children)) out += extractText(c.children);
  }
  return out;
}

/** Adds the parts of a text in the colours that the texts inside it set. */
function addTextRuns(runs, children, color) {
  if (!Array.isArray(children)) return runs;
  for (let i = 0; i < children.length; i++) {
    const c = children[i];
    if (!c) continue;
    const own = (c.style && c.style.color) || c.color || color;
    if (Array.isArray(c.runs) || Array.isArray(c.children)) {
      addTextRuns(runs, c.runs || c.children, own);
      continue;
    }
    const text = extractText([c]);
    const last = runs[runs.length - 1];
    if (!text) continue;
    if (last && last.color === own) last.text += text;
    else runs.push({ text, color: own });
  }
  return runs;
}

export function View(props) {
  const style = flattenStyle(props && props.style);
  if (props && typeof props.onLayout === "function") {
    const w = __availWidthStack[__availWidthStack.length - 1] || 1000;
    const layoutKey = __activePath + ":L" + __nextLayoutId();
    if (__layoutWidths[layoutKey] !== w) {
      __layoutWidths[layoutKey] = w;
      const cb = props.onLayout;
      __pendingEffects.push({
        slot: { cleanup: null },
        fn: () => cb({ nativeEvent: { layout: { x: 0, y: 0, width: w, height: 800 } } }),
      });
    }
  }
  const kids = (props && props.children) || [];
  // The app has no dragging for plugins, so a handle for it would do nothing.
  const isGrip = kids.length === 1 && kids[0] && kids[0].kind === "icon" && kids[0].name === "GripVertical";
  if (isGrip && typeof props.onResponderMove === "function") {
    return { kind: "vstack", children: [], style: { hidden: true } };
  }
  const kind = style && style.flexDirection === "row" ? "hstack" : "vstack";
  // A node without a style is a fragment to the app, and takes the gap of the stack around it.
  return { kind, children: kids, style: style || {} };
}
View.__primitive = true;

export function ScrollView(props) {
  const style = flattenStyle(props && props.contentContainerStyle) || flattenStyle(props && props.style);
  const node = { kind: "vstack", children: (props && props.children) || [] };
  if (style) {
    // Host page() already supplies the screen background and outer margin.
    delete style.backgroundColor;
    delete style.paddingTop;
    delete style.paddingBottom;
    delete style.paddingLeft;
    delete style.paddingRight;
    if (Object.keys(style).length > 0) node.style = style;
  }
  return node;
}
ScrollView.__primitive = true;

export function FlatList(props) {
  const data = (props && props.data) || [];
  const renderItem = props && props.renderItem;
  const Separator = props && props.ItemSeparatorComponent;
  const children = [];
  if (props && props.ListHeaderComponent) {
    const hdr = typeof props.ListHeaderComponent === "function" ? __renderElement(props.ListHeaderComponent()) : __renderElement(props.ListHeaderComponent);
    const style = flattenStyle(props.ListHeaderComponentStyle);
    if (hdr) children.push(style ? { kind: "vstack", style, children: [hdr] } : hdr);
  }
  if (data.length === 0 && props && props.ListEmptyComponent) {
    const emp = typeof props.ListEmptyComponent === "function" ? __renderElement(props.ListEmptyComponent()) : __renderElement(props.ListEmptyComponent);
    if (emp) children.push(emp);
  }
  if (typeof renderItem === "function") {
    for (let i = 0; i < data.length; i++) {
      if (i > 0 && Separator) {
        const sep = typeof Separator === "function" ? __renderElement(Separator()) : __renderElement(Separator);
        if (sep) children.push(sep);
      }
      const key = typeof (props && props.keyExtractor) === "function" ? props.keyExtractor(data[i], i) : i;
      const saved = __enterComponent("item:" + key);
      let node = null;
      try {
        node = __renderElement(renderItem({ item: data[i], index: i }));
      } finally {
        __leaveComponent(saved);
      }
      if (node) children.push(node);
    }
  }
  if (props && props.ListFooterComponent) {
    const ftr = typeof props.ListFooterComponent === "function" ? __renderElement(props.ListFooterComponent()) : __renderElement(props.ListFooterComponent);
    const style = flattenStyle(props.ListFooterComponentStyle);
    if (ftr) children.push(style ? { kind: "vstack", style, children: [ftr] } : ftr);
  }
  const content = flattenStyle(props && props.contentContainerStyle);
  const gap = content && (content.rowGap !== undefined ? content.rowGap : content.gap);
  return gap === undefined ? { kind: "vstack", children } : { kind: "vstack", style: { gap }, children };
}
FlatList.__primitive = true;

const __BOX_STYLES = [
  "backgroundColor", "borderColor", "borderWidth", "borderRadius",
  "paddingTop", "paddingBottom", "paddingLeft", "paddingRight",
  "marginTop", "marginBottom", "marginLeft", "marginRight",
  "minHeight", "height", "width", "flex", "flexGrow", "opacity", "alignSelf",
];

export function Text(props) {
  const style = flattenStyle(props && props.style);
  const fw = style && style.fontWeight;
  const bold = !!(props && props.bold) || fw === "600" || fw === "700" || fw === "bold";
  const node = {
    kind: "text",
    text: extractText((props && props.children) || []),
    muted: !!(props && props.muted),
    bold,
  };
  if (style) node.style = style;
  const runs = addTextRuns([], props && props.children, style && style.color);
  if (runs.length > 1) node.runs = runs;
  if (typeof (props && props.numberOfLines) === "number") node.numberOfLines = props.numberOfLines;
  if (props && props.selectable) node.selectable = true;
  // The app draws no box for a text itself.
  if (style && (style.backgroundColor || style.borderWidth)) {
    const box = {};
    for (let i = 0; i < __BOX_STYLES.length; i++) {
      const key = __BOX_STYLES[i];
      if (style[key] === undefined) continue;
      box[key] = style[key];
      delete style[key];
    }
    return { kind: "vstack", style: box, children: [node] };
  }
  return node;
}
Text.__primitive = true;

export function Pressable(props) {
  const children = (props && props.children) || [];
  const style = flattenStyle(props && props.style);
  let actionId = (props && props.actionId) || "";
  if (typeof (props && props.onPress) === "function") {
    actionId = __onPress(props.onPress);
  }
  const disabled = !!(props && props.disabled);
  const tooltip = (props && props.accessibilityLabel) || "";
  // An entry is as wide as its menu, not as its label.
  if (style && props.accessibilityRole === "menuitem" && style.flex === undefined) style.flex = 1;
  // Nothing to press, such as an area with a tip: a button would pad it and cut off what it holds.
  if (!actionId && !disabled && children.length > 0) return View({ style: props.style, children });
  if (children.length > 0) {
    const node = { kind: "pressable", children, actionId, disabled };
    if (style) node.style = style;
    if (tooltip) node.tooltip = tooltip;
    return node;
  }
  const label = (props && (props.label || props.title || props.accessibilityLabel)) || "Action";
  const node = { kind: "button", label: "" + label, actionId, disabled };
  if (style) node.style = style;
  return node;
}
Pressable.__primitive = true;
export const TouchableOpacity = Pressable;
export const Button = Pressable;

export function TextInput(props) {
  const style = flattenStyle(props && props.style);
  const inputId = __nextInputId();
  if (typeof (props && props.onChangeText) === "function") {
    __inputCallbacks[inputId] = props.onChangeText;
  }
  const node = {
    kind: "input",
    inputId,
    value: (props && typeof props.value === "string") ? props.value : "",
    placeholder: (props && typeof props.placeholder === "string") ? props.placeholder : "",
    multiline: !!(props && props.multiline),
    editable: !(props && props.editable === false),
    autoFocus: !!(props && props.autoFocus),
  };
  if (style) node.style = style;
  return node;
}
TextInput.__primitive = true;

export function Switch(props) {
  let actionId = "";
  const on = !!(props && props.value);
  if (typeof (props && props.onValueChange) === "function") {
    const next = !on;
    actionId = __onPress(() => props.onValueChange(next));
  }
  return {
    kind: "switch",
    value: on,
    label: (props && (props.label || props.accessibilityLabel)) ? "" + (props.label || props.accessibilityLabel) : "",
    actionId,
    disabled: !!(props && props.disabled),
  };
}

export function ActivityIndicator(props) {
  const p = props || {};
  if (p.animating === false) return null;
  const size = typeof p.size === "number" ? p.size : p.size === "large" ? 28 : 16;
  return { kind: "spinner", size, color: p.color ? "" + p.color : undefined };
}

export function Badge(props) {
  const style = flattenStyle(props && props.style);
  const node = { kind: "badge", text: (props && (props.text || props.label)) || extractText((props && props.children) || "") || "" };
  if (style) node.style = style;
  return node;
}

export function WorkspaceRowBadge(props) {
  return { kind: "badge", text: (props && props.label) || "" };
}

/** The name of an icon that is given as a name or as a component. */
function __iconName(icon) {
  if (typeof icon === "string") return icon;
  if (typeof icon !== "function") return "";
  try {
    const rendered = __renderElement(icon({ size: 14 }));
    if (rendered && rendered.kind === "icon" && typeof rendered.name === "string") return rendered.name;
  } catch {}
  return "";
}

export function SidebarFooterIcon(props) {
  const icon = __iconName(props && props.icon);
  const label = (props && (props.label || props.accessibilityLabel)) ? "" + (props.label || props.accessibilityLabel) : "";
  const badge = props && props.badge && props.badge.text ? props.badge : null;
  let actionId = "";
  if (typeof (props && props.onPress) === "function") {
    actionId = __onPress(props.onPress);
  }
  const node = { kind: "pill", icon, label, tooltip: label, actionId, active: !!(props && props.active) };
  if (badge) {
    node.badge = "" + badge.text;
    node.tone = badge.tone || "accent";
    const spoken = badge.accessibilityLabel || node.badge;
    node.tooltip = label ? label + ", " + spoken : spoken;
  }
  return node;
}

export function SidebarRow(props) {
  const icon = props && props.icon ? "" + props.icon : "";
  const label = (props && (props.title || props.label)) ? "" + (props.title || props.label) : "";
  const trailing = props && props.trailing !== undefined ? extractText(resolveChildren([props.trailing])) : "";
  const children = [];
  if (icon) children.push({ kind: "icon", name: icon });
  if (label) children.push({ kind: "text", text: label });
  if (trailing) children.push({ kind: "badge", text: trailing });
  return { kind: "hstack", children };
}

export function Action(props) {
  const label = (props && (props.title || props.label)) || extractText((props && props.children) || []) || "Action";
  let actionId = (props && (props.actionId || props.id)) || "";
  if (typeof (props && props.onPress) === "function") {
    actionId = __onPress(props.onPress);
  }
  return { kind: "button", label: "" + label, actionId };
}

export function Toggle(props) {
  const c = useTheme().colors;
  const title = displayString(props && (props.title || props.label)) || "Toggle";
  const on = !!(props && props.value);
  let actionId = "";
  if (typeof (props && props.onValueChange) === "function") {
    actionId = __onPress(() => props.onValueChange({ value: !on }));
  }
  const kids = [];
  const fg = on ? c.accent : c.foregroundMuted;
  if (props && typeof props.icon === "string" && props.icon) {
    kids.push({ kind: "icon", name: props.icon, size: 14, color: fg });
  }
  kids.push({ kind: "text", text: title, style: { fontSize: 12, fontWeight: on ? "600" : "500", color: on ? c.foreground : c.foregroundMuted } });
  return {
    kind: "pressable",
    actionId,
    tooltip: title + (on ? " (on)" : " (off)"),
    disabled: !!(props && props.disabled),
    style: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      paddingLeft: 10,
      paddingRight: 10,
      height: 28,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: on ? c.accent : c.border,
      backgroundColor: on ? c.surface2 : c.surface1,
    },
    children: kids,
  };
}

export function ComposerPill(props) {
  const label = displayString(props && (props.label || props.text || props.title))
    || extractText((props && props.children) || "")
    || "";
  const tooltip = displayString(props && (props.accessibilityLabel || props.tooltip || props.title)) || label;
  const icon = __iconName(props && props.icon);
  let actionId = (props && (props.actionId || props.id)) || "";
  if (typeof (props && props.onPress) === "function") {
    actionId = __onPress(props.onPress);
  }
  if (!label && !icon) return null;
  const node = { kind: "pill", label, tooltip, actionId, disabled: !!(props && props.disabled) };
  if (icon) node.icon = icon;
  return node;
}

export function Icon(props) {
  if (!props || !props.name) return null;
  const node = { kind: "icon", name: "" + props.name };
  if (typeof props.size === "number") node.size = props.size;
  if (typeof props.color === "string") node.color = props.color;
  return node;
}

export function ProviderIcon(props) {
  const name = (props && (props.provider || props.family || props.name)) || "Bot";
  const node = { kind: "icon", name: "provider:" + name, size: (props && props.size) || 16 };
  if (props && typeof props.color === "string") node.color = props.color;
  return node;
}

export function Modal(props) {
  if (props && (props.visible === false || props.open === false)) return null;
  const node = { kind: "dialog", title: displayString(props && props.title), children: (props && props.children) || [] };
  if (props && (typeof props.onOpenChange === "function" || typeof props.onRequestClose === "function")) {
    node.closeId = __onPress(() => {
      if (typeof props.onOpenChange === "function") props.onOpenChange(false);
      else props.onRequestClose();
    });
  }
  return node;
}
Modal.__primitive = true;
// Its parts are as far apart as those of the dialog.
Modal.Content = (props) => {
  const node = { kind: "vstack", children: (props && props.children) || [] };
  const style = flattenStyle(props && props.style);
  if (style) node.style = Object.assign({ gap: 16 }, style);
  return node;
};
Modal.Content.__primitive = true;
Modal.Header = View;
Modal.Footer = View;

export function Select(props) {
  const title = displayString(props && (props.title || props.label || props.placeholder)) || "Select";
  const rawVal = props && props.value !== undefined && props.value !== null ? props.value : "";
  const valueId = (rawVal && typeof rawVal === "object")
    ? (typeof rawVal.id === "string" ? rawVal.id : (typeof rawVal.value === "string" ? rawVal.value : ""))
    : (typeof rawVal === "string" || typeof rawVal === "number" ? "" + rawVal : "");
  const display = displayString(rawVal);
  const icon = (props && typeof props.icon === "string") ? props.icon : "";
  const rawOpts = (props && Array.isArray(props.options))
    ? props.options
    : ((props && Array.isArray(props.items)) ? props.items : []);
  const options = [];
  for (let i = 0; i < rawOpts.length; i++) {
    const opt = rawOpts[i];
    if (!opt) continue;
    const optVal = opt.value !== undefined && opt.value !== null
      ? "" + opt.value
      : (opt.id !== undefined ? "" + opt.id : "");
    const optLabel = displayString(opt) || optVal;
    let actionId = "";
    if (typeof (props && props.onValueChange) === "function") {
      const chosenVal = opt.value !== undefined ? opt.value : (opt.id !== undefined ? opt.id : optVal);
      actionId = __onPress(() => props.onValueChange({ value: chosenVal }));
    } else if (typeof (props && props.onSelect) === "function") {
      actionId = __onPress(() => props.onSelect({ item: opt }));
    } else if (typeof (props && props.onChange) === "function") {
      const chosenVal = opt.value !== undefined ? opt.value : optVal;
      actionId = __onPress(() => props.onChange(chosenVal));
    }
    options.push({
      value: optVal,
      label: optLabel,
      detail: displayString(opt.description),
      actionId,
    });
  }
  if (options.length === 0 && props && typeof props.search === "function") {
    const ckey = __activePath + ":" + (__hostInput.agentId || "") + ":" + valueId;
    const cached = __comboboxCache[ckey];
    if (Array.isArray(cached)) {
      for (let i = 0; i < cached.length; i++) {
        const item = cached[i];
        if (!item) continue;
        const itemId = typeof item.id === "string" ? item.id : (item.value !== undefined ? "" + item.value : "" + i);
        const itemLabel = displayString(item) || itemId;
        let actionId = "";
        if (typeof props.onSelect === "function") {
          actionId = __onPress(() => props.onSelect({ item }));
        }
        options.push({
          value: itemId,
          label: itemLabel,
          detail: displayString(item.description),
          actionId,
        });
      }
    }
    if (!__comboboxQueried[ckey]) {
      __comboboxQueried[ckey] = true;
      try {
        const res = props.search({ query: "" });
        const store = (items) => {
          if (!Array.isArray(items)) return;
          const prev = __comboboxCache[ckey];
          __comboboxCache[ckey] = items;
          let changed = !prev || prev.length !== items.length;
          if (!changed) {
            for (let i = 0; i < items.length; i++) {
              const a = prev[i];
              const b = items[i];
              if (!a || !b || a.id !== b.id || a.label !== b.label || a.description !== b.description) {
                changed = true;
                break;
              }
            }
          }
          if (changed) {
            __drawAgain();
          }
        };
        if (Array.isArray(res)) {
          store(res);
          if (options.length === 0 && res.length > 0) {
            for (let i = 0; i < res.length; i++) {
              const item = res[i];
              if (!item) continue;
              const itemId = typeof item.id === "string" ? item.id : (item.value !== undefined ? "" + item.value : "" + i);
              const itemLabel = displayString(item) || itemId;
              let actionId = "";
              if (typeof props.onSelect === "function") {
                actionId = __onPress(() => props.onSelect({ item }));
              }
              options.push({
                value: itemId,
                label: itemLabel,
                detail: displayString(item.description),
                actionId,
              });
            }
          }
        } else if (res && typeof res.then === "function") {
          res.then(store);
        }
      } catch {}
    }
  }
  if (options.length === 0 && !display && !icon) return null;
  const node = {
    kind: "select",
    id: __activePath,
    label: title,
    value: valueId,
    display,
    options,
    disabled: !!(props && props.disabled),
  };
  if (icon) node.icon = icon;
  return node;
}

export const Combobox = Select;

export function syncPromise(value, rejected) {
  return {
    then(onFulfilled, onRejected) {
      if (rejected) {
        if (typeof onRejected === "function") {
          try { return syncPromise(onRejected(value), false); } catch (e) { return syncPromise(e, true); }
        }
        return syncPromise(value, true);
      }
      if (typeof onFulfilled === "function") {
        try { return syncPromise(onFulfilled(value), false); } catch (e) { return syncPromise(e, true); }
      }
      return syncPromise(value, false);
    },
    catch(onRejected) {
      if (rejected && typeof onRejected === "function") {
        try { return syncPromise(onRejected(value), false); } catch (e) { return syncPromise(e, true); }
      }
      return this;
    },
    finally(cb) {
      if (typeof cb === "function") {
        try { cb(); } catch {}
      }
      return this;
    },
  };
}

export function copyText(text) {
  __hostEffects.push({ kind: "copy", text: "" + (text || "") });
  return syncPromise(true);
}

export function openExternalUrl(url) {
  __hostEffects.push({ kind: "openUrl", url: "" + (url || "") });
  return syncPromise(undefined);
}

function toast(msg, variant) {
  __hostEffects.push({ kind: "toast", message: "" + msg, variant: "" + (variant || "") });
}

const __toastApi = {
  show(msg, options) { toast(msg, options && options.variant); },
  success(msg) { toast(msg, "success"); },
  error(msg) { toast(msg, "error"); },
  info(msg) { toast(msg, "info"); },
};
export function useToast() { return __toastApi; }

export function useWindowDimensions() {
  const w = (__hostInput.layout && typeof __hostInput.layout.width === "number" && __hostInput.layout.width > 0)
    ? __hostInput.layout.width
    : 1280;
  return { width: w, height: 820, scale: 1, fontScale: 1 };
}

function AnimatedValue(v) {
  this._v = v || 0;
  this.interpolate = () => this._v;
  this.setValue = (n) => { this._v = n; };
  this.stopAnimation = (cb) => { if (typeof cb === "function") cb(this._v); };
}
function AnimatedValueXY(v) {
  this.x = new AnimatedValue((v && v.x) || 0);
  this.y = new AnimatedValue((v && v.y) || 0);
  this.setValue = (n) => { this.x._v = (n && n.x) || 0; this.y._v = (n && n.y) || 0; };
  this.getLayout = () => ({ left: this.x._v, top: this.y._v });
  this.getTranslateTransform = () => [];
}
export const Easing = {
  linear: (t) => t,
  cubic: (t) => t * t * t,
  out: (ease) => (t) => 1 - ease(1 - t),
};
export const Animated = {
  View,
  Text,
  ScrollView,
  FlatList,
  Image,
  Value: AnimatedValue,
  ValueXY: AnimatedValueXY,
  createAnimatedComponent: (Comp) => Comp || View,
  timing: () => ({ start(cb) { if (typeof cb === "function") cb({ finished: true }); }, stop() {} }),
  spring: () => ({ start(cb) { if (typeof cb === "function") cb({ finished: true }); }, stop() {} }),
  decay: () => ({ start(cb) { if (typeof cb === "function") cb({ finished: true }); }, stop() {} }),
  delay: () => ({ start(cb) { if (typeof cb === "function") cb({ finished: true }); }, stop() {} }),
  loop: () => ({ start() {}, stop() {} }),
  parallel: () => ({ start(cb) { if (typeof cb === "function") cb({ finished: true }); }, stop() {} }),
  sequence: () => ({ start(cb) { if (typeof cb === "function") cb({ finished: true }); }, stop() {} }),
  stagger: () => ({ start(cb) { if (typeof cb === "function") cb({ finished: true }); }, stop() {} }),
  event: () => () => {},
  add: (a) => a,
  subtract: (a) => a,
  multiply: (a) => a,
  divide: (a) => a,
  modulo: (a) => a,
  diffClamp: (a) => a,
};

export const SafeAreaView = View;
export const VirtualizedList = FlatList;
export function Image(_props) { return null; }
export const Dimensions = {
  get: () => {
    const w = (__hostInput.layout && typeof __hostInput.layout.width === "number" && __hostInput.layout.width > 0)
      ? __hostInput.layout.width
      : 1280;
    return { width: w, height: 820, scale: 1, fontScale: 1 };
  },
  addEventListener: () => ({ remove() {} }),
};
export const PixelRatio = { get: () => 1, getFontScale: () => 1, roundToNearestPixel: (n) => Math.round(n) };
export const Linking = { openURL: openExternalUrl, canOpenURL: () => syncPromise(true) };
export const StatusBar = { currentHeight: 0 };
export const PanResponder = { create: () => ({ panHandlers: {} }) };
export const AccessibilityInfo = { isReduceMotionEnabled: () => syncPromise(false), addEventListener: () => ({ remove() {} }) };
export const Keyboard = { metrics: () => undefined, addListener: () => ({ remove() {} }), dismiss() {} };
export const I18nManager = { isRTL: false, getConstants: () => ({ localeIdentifier: "en_US" }) };
export const NativeModules = {};
export const TurboModuleRegistry = { get: () => null };
export const UIManager = {};
export const Settings = { get: () => undefined };
export function Markdown(props) {
  const txt = (props && (props.children || props.content || props.markdown)) || "";
  return { kind: "text", text: typeof txt === "string" ? txt : extractText(Array.isArray(txt) ? txt : [txt]) };
}
export function HtmlFrame(props) {
  return { kind: "text", text: (props && props.title) || "HTML content", muted: true };
}
export function DocumentFrame(props) {
  return { kind: "vstack", children: (props && props.children) || [] };
}
DocumentFrame.__primitive = true;

export function Divider() {
  return { kind: "divider" };
}

export function SettingsSection(props) {
  const c = useTheme().colors;
  const kids = [];
  if (props && props.title) {
    kids.push({ kind: "text", text: "" + props.title, bold: true, style: { fontSize: 13, fontWeight: "600", color: c.foreground } });
  }
  if (props && props.description) {
    kids.push({ kind: "text", text: "" + props.description, muted: true, style: { fontSize: 12, color: c.foregroundMuted } });
  }
  if (props && Array.isArray(props.children)) {
    for (let i = 0; i < props.children.length; i++) kids.push(props.children[i]);
  }
  return { kind: "vstack", style: { gap: 8, marginBottom: 24 }, children: kids };
}
SettingsSection.__primitive = true;

export function SettingsCard(props) {
  const c = useTheme().colors;
  const raw = (props && props.children) || [];
  const kids = [];
  for (let i = 0; i < raw.length; i++) {
    if (i > 0) kids.push({ kind: "divider" });
    kids.push(raw[i]);
  }
  return {
    kind: "vstack",
    style: {
      gap: 0,
      paddingLeft: 12,
      paddingRight: 12,
      paddingTop: 4,
      paddingBottom: 4,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: c.border,
      backgroundColor: c.surface1,
    },
    children: kids,
  };
}
SettingsCard.__primitive = true;

export function SettingsRow(props) {
  const c = useTheme().colors;
  const left = [];
  if (props && (props.title || props.label)) {
    left.push({ kind: "text", text: "" + (props.title || props.label), style: { fontSize: 13, color: c.foreground } });
  }
  if (props && (props.description || props.hint)) {
    left.push({ kind: "text", text: "" + (props.description || props.hint), muted: true, style: { fontSize: 12, color: c.foregroundMuted } });
  }
  const kids = [];
  if (left.length > 0) kids.push({ kind: "vstack", style: { flex: 1, gap: 2 }, children: left });
  if (props && Array.isArray(props.children)) {
    for (let i = 0; i < props.children.length; i++) kids.push(props.children[i]);
  }
  return { kind: "hstack", style: { flexDirection: "row", alignItems: "center", gap: 12, paddingTop: 8, paddingBottom: 8 }, children: kids };
}
SettingsRow.__primitive = true;

export function SettingsInput(props) {
  const c = useTheme().colors;
  const val = (props && (props.value !== undefined ? props.value : props.initialValue));
  const textVal = val !== undefined && val !== null ? "" + val : "";
  const inputId = __nextInputId();
  if (typeof (props && props.onChangeText) === "function") {
    __inputCallbacks[inputId] = props.onChangeText;
  }
  const kids = [];
  if (props && props.label) {
    kids.push({ kind: "text", text: "" + props.label, style: { fontSize: 13, color: c.foreground } });
  }
  if (props && props.hint) {
    kids.push({ kind: "text", text: "" + props.hint, muted: true, style: { fontSize: 12, color: c.foregroundMuted } });
  }
  kids.push({
    kind: "input",
    inputId,
    value: textVal,
    placeholder: (props && typeof props.placeholder === "string") ? props.placeholder : "",
    multiline: !!(props && props.multiline),
    editable: !(props && props.disabled),
    style: { borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, borderRadius: 6 },
  });
  if (props && props.error) {
    kids.push({ kind: "text", text: "" + props.error, style: { fontSize: 12, color: c.statusDanger } });
  }
  return { kind: "vstack", style: { gap: 4, paddingTop: 8, paddingBottom: 8 }, children: kids };
}

export function SettingsSwitch(props) {
  const c = useTheme().colors;
  const label = (props && props.label) || "Toggle";
  const on = !!(props && props.value);
  let actionId = "";
  if (typeof (props && props.onValueChange) === "function") {
    actionId = __onPress(() => props.onValueChange(!on));
  }
  const left = [{ kind: "text", text: "" + label, style: { fontSize: 13, color: c.foreground } }];
  if (props && props.hint) {
    left.push({ kind: "text", text: "" + props.hint, muted: true, style: { fontSize: 12, color: c.foregroundMuted } });
  }
  return {
    kind: "hstack",
    style: { flexDirection: "row", alignItems: "center", gap: 12, paddingTop: 8, paddingBottom: 8 },
    children: [
      { kind: "vstack", style: { flex: 1, gap: 2 }, children: left },
      { kind: "switch", value: on, label: "" + label, actionId, disabled: !!(props && props.disabled) },
    ],
  };
}

export function SettingsSelect(props) {
  const c = useTheme().colors;
  const label = (props && props.label) || "Select";
  const val = (props && props.value !== undefined && props.value !== null) ? "" + props.value : "";
  const rawOpts = (props && Array.isArray(props.options)) ? props.options : [];
  const options = [];
  for (let i = 0; i < rawOpts.length; i++) {
    const opt = rawOpts[i];
    if (!opt) continue;
    const optVal = opt.value !== undefined && opt.value !== null ? "" + opt.value : "";
    const optLabel = opt.label !== undefined ? "" + opt.label : optVal;
    let actionId = "";
    if (typeof (props && props.onValueChange) === "function") {
      actionId = __onPress(() => props.onValueChange(opt.value));
    }
    options.push({ value: optVal, label: optLabel, actionId });
  }
  const left = [{ kind: "text", text: "" + label, style: { fontSize: 13, color: c.foreground } }];
  if (props && props.hint) {
    left.push({ kind: "text", text: "" + props.hint, muted: true, style: { fontSize: 12, color: c.foregroundMuted } });
  }
  return {
    kind: "hstack",
    style: { flexDirection: "row", alignItems: "center", gap: 12, paddingTop: 8, paddingBottom: 8 },
    children: [
      { kind: "vstack", style: { flex: 1, gap: 2 }, children: left },
      { kind: "select", id: __activePath, label: "" + label, value: val, options, disabled: !!(props && props.disabled) },
    ],
  };
}

export function SettingsAction(props) {
  const c = useTheme().colors;
  const label = (props && (props.label || props.title)) || "";
  const btnLabel = (props && (props.actionLabel || props.buttonLabel || props.label || props.title)) || "Action";
  let actionId = (props && props.actionId) || "";
  if (typeof (props && props.onPress) === "function") {
    actionId = __onPress(props.onPress);
  }
  const btn = { kind: "button", label: "" + btnLabel, actionId, disabled: !!(props && props.disabled) };
  if (!label || label === btnLabel) return btn;
  const left = [{ kind: "text", text: "" + label, style: { fontSize: 13, color: c.foreground } }];
  if (props && props.hint) {
    left.push({ kind: "text", text: "" + props.hint, muted: true, style: { fontSize: 12, color: c.foregroundMuted } });
  }
  return {
    kind: "hstack",
    style: { flexDirection: "row", alignItems: "center", gap: 12, paddingTop: 8, paddingBottom: 8 },
    children: [
      { kind: "vstack", style: { flex: 1, gap: 2 }, children: left },
      btn,
    ],
  };
}

export const Platform = { OS: "web", select: (m) => (m && (m.web || m.linux || m.default)) };
export const StyleSheet = { create: (s) => s, hairlineWidth: 1, flatten: (s) => s || {} };
export const React = {
  createElement: h,
  cloneElement,
  isValidElement,
  Fragment,
  Component,
  PureComponent,
  Children,
  useState,
  useReducer,
  useMemo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  useId,
  useDeferredValue,
  useTransition,
  startTransition,
  useInsertionEffect,
  useImperativeHandle,
  useDebugValue,
  createContext,
  useContext,
  memo,
  forwardRef,
};
export default React;
