import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExtensions } from "../src/extensions";
import type { InstalledExtension } from "../src/plugin-packages";
import { partsOfExtension } from "../src/plugin-packages/extension-parts";
import { PLUGIN_API_VERSION, type Extension, type PluginSettingsDeclaration } from "../src/plugins";
import type { RepositoryConfig } from "../src/repository-config";
import { storePlugin } from "./packaged-plugin";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

export const admin = { workspaceId: "w", userId: "ada" };
export const repositoryFile = (plugins?: string[]): RepositoryConfig => ({
  vm: { packages: [] },
  mainCommit: "abcd",
  ...(plugins ? { plugins } : {}),
});
type Parts = Partial<Pick<Extension, "on" | "agent" | "data" | "request">> & {
  settings?: PluginSettingsDeclaration;
  needs?: Extension["definition"]["needs"];
};

/* Why: One workspace with an admin, and extensions that run without a package build. */
export async function extensionSite(cleanups: (() => unknown)[], stop?: AbortSignal) {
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
  const build = (name: string, { settings, needs = [], ...parts }: Parts, version = "1.0.0") => {
    const changes = Object.values(parts.agent?.tools ?? {}).some((tool) => tool.changes);
    const definition: Extension["definition"] = {
      ...{ kind: "extension", name, apiVersion: PLUGIN_API_VERSION },
      implementationVersion: version,
      needs: changes ? [...needs, "tools.write"] : needs,
      ...(settings ? { settings } : {}),
    };
    const extension: Extension = { definition, ...parts };
    const sha256 = `${name}-${version}`;
    const made: InstalledExtension = {
      ...{ package: `@acme/${name}`, label: name, build: sha256, extension },
    };
    const manifest = {
      ...{ package: made.package, version, kind: "extension", id: name, sha256, label: name },
      ...{ apiVersion: PLUGIN_API_VERSION, needs: definition.needs, settings },
      ...partsOfExtension(extension),
    };
    return {
      ...{ made, definition },
      store: (at = 0) => storePlugin(db, manifest, new Uint8Array(1), at),
    };
  };
  const install = async (name: string, parts: Parts) => {
    const { made, definition, store } = build(name, parts);
    await store();
    running.push(made);
    return definition;
  };
  const extensions = createExtensions(db, dir, [], () => running, undefined, stop);
  return { db, dir, extensions, running, build, install };
}
