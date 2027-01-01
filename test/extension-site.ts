import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExtensions } from "../src/extensions";
import type { InstalledExtension } from "../src/plugin-packages";
import { partsOfExtension } from "../src/plugin-packages/extension-parts";
import {
  PLUGIN_API_VERSION,
  type Extension,
  type PluginSettingsDeclaration,
  type SecretsProvider,
} from "../src/plugins";
import type { RepositoryConfig } from "../src/repository-config";
import { OutboxDispatcher, type Db } from "../src/db";
import { storePlugin } from "./packaged-plugin";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

export const admin = { workspaceId: "w", userId: "ada" };
export const repositoryFile = (plugins?: string[]): RepositoryConfig => ({
  vm: { packages: [] },
  mainCommit: "abcd",
  ...(plugins ? { plugins } : {}),
});
type Parts = Partial<
  Pick<Extension, "on" | "agent" | "data" | "request" | "health" | "details">
> & {
  settings?: PluginSettingsDeclaration;
  needs?: Extension["definition"]["needs"];
};

/* Why: What Paws keeps of a plugin that runs. */
export function asInstalled(extension: Extension): InstalledExtension {
  const { name, implementationVersion } = extension.definition;
  const build = `${name}-${implementationVersion}`;
  return { package: `@acme/${name}`, label: name, build, extension };
}

function packaged(db: Db, extension: Extension) {
  const { name, implementationVersion: version, needs, settings } = extension.definition;
  const made = asInstalled(extension);
  const sha256 = made.build;
  const manifest = {
    ...{
      package: made.package,
      version,
      kind: "extension" as const,
      id: name,
      sha256,
      label: name,
    },
    ...{ apiVersion: PLUGIN_API_VERSION, needs, settings },
    ...partsOfExtension(extension),
  };
  return { made, store: (at = 0) => storePlugin(db, manifest, new Uint8Array(1), at) };
}

/* Why: A plugin that Paws can run, without a package build. */
export async function installExtension(db: Db, extension: Extension) {
  const { made, store } = packaged(db, extension);
  await store();
  return made;
}

/* Why: Brings the waiting events to the extensions, `after` this many milliseconds. */
export function eventDelivery(
  db: Db,
  { deliverEvent }: Pick<ReturnType<typeof createExtensions>, "deliverEvent">,
) {
  let at = Date.now();
  const dispatcher = new OutboxDispatcher(db, { now: () => at, mono: () => at });
  dispatcher.setTargetHandler("extension", deliverEvent);
  return async (after = 0) => {
    at += after;
    await dispatcher.tick();
    await dispatcher.idle();
  };
}

/* Why: One workspace with an admin, and extensions that run without a package build. */
export async function extensionSite(
  cleanups: (() => unknown)[],
  stop?: AbortSignal,
  plugins: readonly SecretsProvider[] = [],
) {
  const { db, close } = await tempStore();
  const dir = mkdtempSync(join(tmpdir(), "paws-extensions-"));
  cleanups.push(close, () => rmSync(dir, { recursive: true, force: true }));
  await seed(
    db,
    (q) => q.orm.insert(q.t.workspace).values({ id: "w", name: "w", createdAt: 1 }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "ada", name: "ada", email: "ada@example.test", githubId: 1 }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        ...{ ...admin, role: "admin", source: "manual", active: 1, checkedAt: 1 },
      }),
  );
  const running: InstalledExtension[] = [];
  const build = (name: string, { settings, needs = [], ...parts }: Parts, version?: string) => {
    const changes = Object.values(parts.agent?.tools ?? {}).some((tool) => tool.changes);
    const definition: Extension["definition"] = {
      ...{ kind: "extension", name, apiVersion: PLUGIN_API_VERSION },
      implementationVersion: version ?? "1.0.0",
      needs: changes ? [...needs, "tools.write"] : needs,
      ...(settings ? { settings } : {}),
    };
    return { definition, ...packaged(db, { definition, ...parts }) };
  };
  const installPlugin = async (extension: Extension) => {
    running.push(await installExtension(db, extension));
    return extension.definition;
  };
  const install = async (name: string, parts: Parts) => {
    const { made, definition, store } = build(name, parts);
    await store();
    running.push(made);
    return definition;
  };
  const extensions = createExtensions(db, dir, plugins, () => running, undefined, stop);
  return { db, dir, extensions, running, build, install, installPlugin };
}
