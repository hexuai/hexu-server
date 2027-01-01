import { expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stageSubscriptionImport } from "./stage-subscription-import";
import { signInTicket } from "./subscription-handoff";

const SUBSCRIPTIONS_PLUGIN = resolve(
  process.env.HEXU_PLUGINS_DIR || join(import.meta.dir, "..", "..", "hexu", "plugins"),
  "subscriptions",
);
const withSubscriptions = test.skipIf(!existsSync(join(SUBSCRIPTIONS_PLUGIN, "server/service.ts")));

withSubscriptions("the staged service registers each isolated sign-in once", async () => {
  const root = mkdtempSync(join(tmpdir(), "hexu-ui-handoff-"));
  try {
    const plugin = SUBSCRIPTIONS_PLUGIN;
    for (const file of ["server/service.ts", "shared/model.ts"]) {
      mkdirSync(join(root, file.split("/")[0]));
      copyFileSync(join(plugin, file), join(root, file));
    }
    stageSubscriptionImport(root);
    const service = readFileSync(join(root, "server/service.ts"), "utf8");
    expect(service).toContain("localSignInImport: true");
    expect(readFileSync(join(root, "shared/model.ts"), "utf8")).toContain("localSignInImport: z.boolean().optional()");
    // Exercise the staged method with a local store and an offline identity reader.
    const method = service.slice(service.indexOf("async importAccount(input:"), service.indexOf("const home = await chooseImportedHome(input"));
    const fixture = `
      import { signInTicket } from "./subscription-handoff";
      import { mkdir } from "node:fs/promises";
      import { join } from "node:path";
      const dataDir = () => import.meta.dir;
      const homesDir = () => join(dataDir(), "homes");
      const claudeCliCredentialConflict = () => false;
      const newAccount = a => a;
      const applyIdentity = (a, i) => Object.assign(a, i);
      const enforceSubscriptionLoginPair = () => {};
      const findAccount = (s, id) => s.accounts.find(a => a.id === id);
      const managedLoginDuplicate = (s, family) => s.accounts.find(a => a.family === family);
      export class Fixture {
        state = {accounts: [], cleanup: {}};
        store = {update: fn => fn(this.state)};
        accountSettings = {run: fn => fn()};
        adapters = new Proxy({}, { get() {
          return {prepareHome() {}, identity: () => ({signedIn:true, identity:"fixture"})};
        }});
        async withNewHome(family, make) {
          const id = family + "-" + this.state.accounts.length;
          await make(id, join(homesDir(), id));
          return id;
        }
        async placeHomes() {}
        async refreshLaunchers() {}
        ${method}
        throw new Error("unexpected legacy import");
        }
      }`;
    const entry = join(root, "server/fixture.ts");
    writeFileSync(entry, fixture);
    const { Fixture } = await import(entry);
    const instance = new Fixture();
    for (const [family, file] of Object.entries({
      claude: ".credentials.json", codex: "auth.json", grok: "auth.json",
      antigravity: ".gemini/antigravity-cli/antigravity-oauth-token", muse: "muse/auth.json",
    })) {
      const ticket = `setup-${family}-${"a".repeat(32)}`;
      const dir = join(root, "server", ticket);
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(join(dir, "auth"), "{}", { mode: 0o600 });
      if (family === "claude") writeFileSync(join(dir, "profile"), "{}", { mode: 0o600 });
      const id = await instance.importAccount(ticket);
      const account = instance.state.accounts.at(-1);
      expect(account).toMatchObject({ id, family, kind: "managed", signedIn: true });
      expect(existsSync(join(dir, "auth"))).toBe(false);
      expect(existsSync(join(account.home, file))).toBe(true);
      expect(existsSync(join(account.home, ".claude.json"))).toBe(family === "claude");
      if (process.platform !== "win32") {
        expect(statSync(account.home).mode & 0o777).toBe(0o700);
        expect(statSync(join(account.home, file)).mode & 0o777).toBe(0o600);
      }
      await expect(instance.importAccount(ticket)).rejects.toThrow("Could not import");
      writeFileSync(join(dir, "auth"), "{}", { mode: 0o600 });
      await expect(instance.importAccount(ticket)).rejects.toThrow("Could not import");
    }
    expect(instance.state.accounts.length).toBe(5);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects arbitrary paths and non-private handoffs", async () => {
  const root = mkdtempSync(join(tmpdir(), "hexu-ui-private-"));
  try {
    const name = "setup-grok-" + "a".repeat(32);
    expect(signInTicket(root, "../" + name)).toBeNull();
    expect(signInTicket(root, name.replace("grok", "other"))).toBeNull();
    mkdirSync(join(root, name));
    const source = join(root, name, "auth");
    writeFileSync(source, "{}");
    if (process.platform !== "win32") {
      chmodSync(source, 0o644);
      await expect(signInTicket(root, name)!.consume(join(root, "profile"))).rejects.toThrow("private");
      expect(existsSync(join(root, "profile"))).toBe(false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

withSubscriptions("staged subscriptions dataDir uses subscriptions/data on fresh homes and preserves legacy paseo-subscriptions/data", async () => {
  const root = mkdtempSync(join(tmpdir(), "hexu-ui-subs-paths-"));
  const prevHome = process.env.PASEO_HOME;
  try {
    const plugin = SUBSCRIPTIONS_PLUGIN;
    for (const file of ["server/service.ts", "shared/model.ts", "server/storage/paths.ts", "index.server.ts"]) {
      const dest = join(root, file);
      mkdirSync(join(dest, ".."), { recursive: true });
      copyFileSync(join(plugin, file), dest);
    }
    stageSubscriptionImport(root);
    const paths = await import(join(root, "server/storage/paths.ts"));

    const freshHome = join(root, "fresh-home");
    mkdirSync(freshHome, { recursive: true });
    process.env.PASEO_HOME = freshHome;
    expect(paths.dataDir()).toBe(join(freshHome, "subscriptions", "data"));
    expect(paths.paseoBin()).toBe(join(freshHome, "subscriptions", "bin"));

    const legacyHome = join(root, "legacy-home");
    mkdirSync(join(legacyHome, "paseo-subscriptions", "data"), { recursive: true });
    process.env.PASEO_HOME = legacyHome;
    expect(paths.dataDir()).toBe(join(legacyHome, "paseo-subscriptions", "data"));
    expect(paths.paseoBin()).toBe(join(legacyHome, "paseo-subscriptions", "bin"));

    mkdirSync(join(legacyHome, "subscriptions", "data"), { recursive: true });
    expect(paths.dataDir()).toBe(join(legacyHome, "subscriptions", "data"));
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    rmSync(root, { recursive: true, force: true });
  }
});
