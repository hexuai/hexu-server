// Only the bundled copy advertises local handoff support and unprefixed data paths. Keep the upstream checkout unchanged.
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function extend(file: string, edits: [string, string][]) {
  let source = readFileSync(file, "utf8");
  for (const [anchor, addition] of edits) {
    if (source.split(anchor).length !== 2) throw new Error("Check the bundled Subscriptions import contract in " + file);
    source = source.replace(anchor, () => anchor + addition);
  }
  writeFileSync(file, source);
}

function replaceExact(file: string, replacements: [string, string][]) {
  let source = readFileSync(file, "utf8");
  for (const [target, replacement] of replacements) {
    if (source.split(target).length !== 2) throw new Error("Check the bundled Subscriptions path contract in " + file);
    source = source.replace(target, () => replacement);
  }
  writeFileSync(file, source);
}

export function stageSubscriptionImport(root: string) {
  copyFileSync(new URL("./subscription-handoff.ts", import.meta.url), join(root, "server/subscription-handoff.ts"));
  extend(join(root, "shared/model.ts"), [
    ["browserSignIn: z.boolean().default(true),", "\n  localSignInImport: z.boolean().optional(),"],
  ]);
  extend(join(root, "server/service.ts"), [
    ['import { lstat, mkdir, stat } from "node:fs/promises";', '\nimport { signInTicket } from "./subscription-handoff";'],
    ["browserSignIn: this.browserSignIn,", "\n      localSignInImport: true,"],
    ["async importAccount(input: string): Promise<string> {", handoff],
  ]);
  const pathsFile = join(root, "server/storage/paths.ts");
  if (existsSync(pathsFile)) {
    replaceExact(pathsFile, [
      [
        'import { lstat, realpath } from "node:fs/promises";',
        'import { existsSync } from "node:fs";\nimport { lstat, realpath } from "node:fs/promises";',
      ],
      [
        'export function paseoBin(): string | null {\n  return process.env.ZEROSUB_LAUNCHER_DIR?.trim() ? null : join(paseoHome(), "paseo-subscriptions", "bin");\n}\n\n/** Registry and per-account credential homes. */\nexport function dataDir(): string {\n  return join(paseoHome(), "paseo-subscriptions", "data");\n}',
        [
          "function subscriptionsRoot(): string {",
          "  const home = paseoHome();",
          '  const preferred = join(home, "subscriptions");',
          '  const legacy = join(home, "paseo-subscriptions");',
          '  if (existsSync(join(preferred, "data")) || !existsSync(join(legacy, "data"))) return preferred;',
          "  return legacy;",
          "}",
          "",
          "export function paseoBin(): string | null {",
          '  return process.env.ZEROSUB_LAUNCHER_DIR?.trim() ? null : join(subscriptionsRoot(), "bin");',
          "}",
          "",
          "/** Registry and per-account credential homes. */",
          "export function dataDir(): string {",
          '  return join(subscriptionsRoot(), "data");',
          "}",
        ].join("\n"),
      ],
    ]);
  }
  const serverEntry = join(root, "index.server.ts");
  if (existsSync(serverEntry)) {
    replaceExact(serverEntry, [
      [
        'if (lstatSync(join(paseoHome(), "paseo-subscriptions", ".migrating"), { throwIfNoEntry: false })) {',
        'if (lstatSync(join(paseoHome(), "subscriptions", ".migrating"), { throwIfNoEntry: false }) || lstatSync(join(paseoHome(), "paseo-subscriptions", ".migrating"), { throwIfNoEntry: false })) {',
      ],
    ]);
  }
}

// Reuse the plugin's account transaction, identity checks, duplicate policy and unfinished-home cleanup.
// A request can consume only a single private file staged by this computer, never a caller-supplied file.
const handoff = String.raw`
    const ticket = signInTicket(dataDir(), input);
    if (ticket) {
      const { family } = ticket;
      const fail = () => new Error("Could not import this sign-in. Sign in again instead.");
      try {
        const adapter = this.adapters[family];
        await mkdir(homesDir(), { recursive: true, mode: 0o700 });
        const id = await this.withNewHome(family, async (id, home) => {
          await ticket.consume(home);
          if (family === "claude" && await claudeCliCredentialConflict(home)) throw fail();
          await adapter.prepareHome(home);
          const identity = await adapter.identity(home);
          if (!identity.signedIn || !identity.identity || identity.plan === "API key") throw fail();
          await this.accountSettings.run(() => this.store.update((draft) => {
            if (findAccount(draft, id) || managedLoginDuplicate(draft, family, identity)) throw fail();
            const account = newAccount({ id, family, kind: "managed", home });
            draft.accounts.push(account);
            applyIdentity(account, identity, draft);
            enforceSubscriptionLoginPair(draft, account, adapter.portable);
            delete draft.cleanup[home];
          }));
        });
        await this.placeHomes().catch(() => {});
        await this.refreshLaunchers().catch(() => {});
        return id;
      } catch {
        throw fail();
      }
    }`;
