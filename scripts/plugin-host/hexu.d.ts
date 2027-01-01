// The types of "hexu/plugin". docs/reference/plugin-interface.md explains the parts.
declare module "hexu/plugin" {
  export type Node = JSX.Element | string | number | boolean | null | undefined | Node[];
  type Style = Record<string, string | number | undefined>;
  type Colors = Record<
    | "surface0" | "surface1" | "surface2" | "foreground" | "foregroundMuted" | "foregroundExtraMuted" | "accent"
    | "accentForeground" | "border" | "statusSuccess" | "statusWarning" | "statusDanger", string>;

  export function Column(props: { style?: Style; children?: Node }): JSX.Element;
  export function Row(props: { style?: Style; children?: Node }): JSX.Element;
  export function Text(props: { muted?: boolean; bold?: boolean; style?: Style; children?: Node }): JSX.Element;
  export function Button(props: { label: string; disabled?: boolean; onPress: () => unknown }): JSX.Element;
  export function Chip(props: { label: string; tip?: string; onPress: () => unknown }): JSX.Element;
  export function TextField(props: { value: string; placeholder?: string; multiline?: boolean; onChange: (value: string) => void }): JSX.Element;
  export function Switch(props: { value: boolean; label?: string; disabled?: boolean; onChange: (value: boolean) => void }): JSX.Element;
  export function Divider(): JSX.Element;
  export function Icon(props: { name: string; size?: number; color?: string }): JSX.Element;

  export function useState<T>(initial: T | (() => T)): [T, (next: T | ((now: T) => T)) => void];
  export function useEffect(run: () => void | (() => void), deps?: unknown[]): void;
  export function useMemo<T>(make: () => T, deps: unknown[]): T;
  export function useRef<T>(initial: T): { current: T };
  export function useTheme(): { colors: Colors };

  export function toast(message: string): void;
  export function openPage(id: string): void;
  export function openUrl(url: string): void;
  /** Asks the server half of the plugin. */
  export function request<T>(name: string, input?: object): Promise<T>;

  export interface PlaceProps { theme: { colors: Colors }; workspaceId: string | null; agentId: string | null }
  type Component = (props: PlaceProps) => Node;
  export interface HexuUi {
    /** `icon` is a Lucide name. */
    page(def: { id: string; title: string; icon?: string; Component: Component }): void;
    settingsPage(def: { id: string; title: string; Component: Component }): void;
    messageBoxItem(def: { id: string; Component: Component }): void;
    /** Something the Manager can do. `slash` also makes it a slash command, which runs it without input. */
    action(def: {
      id: string;
      title: string;
      description?: string;
      /** The Manager confirms everything but a "read". */
      effect?: "read" | "change";
      /** JSON Schema of the input. */
      input?: object;
      slash?: string;
      run(input: any): unknown;
    }): void;
  }
}
declare namespace JSX {
  interface Element { readonly __el: true }
  interface ElementChildrenAttribute { children: {} }
  interface IntrinsicAttributes { key?: string | number }
}
declare module "react/jsx-runtime" {
  export { JSX };
  export const jsx: unknown, jsxs: unknown, Fragment: unknown;
}
