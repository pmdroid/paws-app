import { eq } from "drizzle-orm";
import { bindWorkItemRepository, putWorkspaceUser, syncWorkspaceMember, type Db } from "../src/db";
import { createOwnExtensions, type Place } from "../src/extensions/own";
import type { InstalledExtension } from "../src/plugin-packages";
import { extension, type Collection, type DataPart } from "../src/plugins/api";
import { storePlugin } from "./packaged-plugin";
import { insertWorkItem, insertWorkStartSteps, seed } from "./pglite-fixtures";

const WORK = [
  ["one", "app", "w"],
  ["two", "app", "w"],
  ["web", "web", "w"],
  ["else", "app", "other"],
] as const;
export const isSeededWork = (id: string | null) => WORK.some(([one]) => one === id);

/* Why: Two workspaces, an admin and a member, and work in two repositories. */
export async function seedWork(db: Db) {
  for (const [id, role] of [
    ["admin", "admin"],
    ["member", "member"],
  ] as const) {
    await putWorkspaceUser(db, {
      id,
      linearUserId: `linear-${id}`,
      name: id === "admin" ? "Ada" : "Mia",
      email: `${id}@example.invalid`,
    });
    for (const workspaceId of ["w", "other"]) {
      await seed(db, (q) =>
        q.orm
          .insert(q.t.workspace)
          .values({ id: workspaceId, name: workspaceId, createdAt: 1 })
          .onConflictDoNothing(),
      );
      if (workspaceId === "w")
        await syncWorkspaceMember(db, {
          ...{ workspaceId, userId: id, role, active: true, teamIds: [], now: 1 },
        });
    }
  }
  for (const [id, repo, workspaceId] of WORK) {
    await insertWorkItem(db, id, 1);
    await bindWorkItemRepository(db, id, {
      ...{ owner: "acme", repo, remoteUrl: `https://github.com/acme/${repo}` },
    });
    await db.run((q) => insertWorkStartSteps(q, id, { workspaceId, userId: "admin" }));
  }
}

/* Why: Stores what the install would store and gives the extension its rows, without building a package. */
export async function dataFor(
  db: Db,
  data: readonly Collection[],
  about: { package?: string; id?: string; at?: number } = {},
) {
  const { package: name = "@acme/paws-findings", id = "notes", at = 1 } = about;
  const build = `${name}-${at}`;
  await storePlugin(
    db,
    {
      ...{ package: name, version: `${at}.0.0`, kind: "extension", id, sha256: build },
      data: data.map(({ name: collection, version }) => ({ name: collection, version })),
    } as never,
    new Uint8Array(),
    at,
  );
  const installed: InstalledExtension = {
    ...{ package: name, label: "Findings", build },
    extension: extension({
      definition: {
        ...{ kind: "extension", name: id, apiVersion: 1, implementationVersion: `${at}.0.0` },
        needs: ["data"],
      },
      data,
    }),
  };
  const own = createOwnExtensions(db, "unused", () => [installed]);
  return (place: Partial<Place> = {}, workspaceId = "w"): DataPart =>
    own.pawsOf(
      installed,
      {
        ...{ workspaceId, values: {}, signal: AbortSignal.timeout(20_000) },
        place: { repository: "acme/app", ...place },
      },
      [],
    ).data;
}

export const rowsOf = (db: Db, collection: string) =>
  db.run((q) =>
    q.all(
      q.orm
        .select()
        .from(q.t.pluginRow)
        .where(eq(q.t.pluginRow.collection, collection))
        .orderBy(q.t.pluginRow.id),
    ),
  );

/* Why: Many rows at once, as an earlier version of the plugin would have left them. */
export async function fillRows(
  db: Db,
  many: number,
  patch: Partial<Db["orm"]["_"]["fullSchema"]["pluginRow"]["$inferInsert"]> = {},
) {
  for (let from = 0; from < many; from += 1_000)
    await seed(db, (q) =>
      q.orm.insert(q.t.pluginRow).values(
        Array.from({ length: Math.min(1_000, many - from) }, (_, row) => ({
          ...{ workspaceId: "w", package: "@acme/paws-findings", plugin: "notes" },
          ...{ collection: "findings", scope: "acme/app", rowKey: `n-${from + row}`, version: 1 },
          ...{ value: { title: "N", status: "open" }, addedHash: "x" },
          ...{ createdAt: 1, updatedAt: 1 },
          ...patch,
        })),
      ),
    );
}
