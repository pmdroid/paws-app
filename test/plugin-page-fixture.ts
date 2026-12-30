import { z } from "zod";
import type { Db } from "../src/db";
import { createOwnExtensions } from "../src/extensions/own";
import type { InstalledExtension } from "../src/plugin-packages";
import { createPluginPageRoute } from "../src/plugin-pages";
import { collection, extension, page, type Extension } from "../src/plugins/api";
import { tempStore } from "./pglite";
import { seedWork } from "./plugin-rows-fixture";
import { storePlugin } from "./packaged-plugin";

export const PACKAGE = "@acme/paws-incidents";

/* Why: One field of each kind that a page can show, and one that it can't. */
export const incidents = collection({
  name: "incidents",
  version: 1,
  value: z.strictObject({
    title: z.string().max(200).meta({ title: "Title" }),
    severity: z
      .union([
        z.literal("high").meta({ title: "High" }),
        z.literal("low").meta({ title: "Low" }),
        z.literal("done").meta({ title: "Done" }),
      ])
      .meta({ title: "Severity" }),
    known: z.boolean().meta({ title: "Known" }),
    score: z.number().meta({ title: "Score" }).optional(),
    seen: z.number().meta({ title: "Last seen", shows: "time" }).optional(),
    source: z.string().max(500).meta({ title: "Source", shows: "link" }).optional(),
    cause: z.string().meta({ title: "Cause", shows: "work" }).optional(),
    note: z.string().max(5_000).meta({ title: "Note" }).optional(),
    tags: z.array(z.string()).optional(),
  }),
});
const needs = ["data"] as const;
const about = {
  ...({ title: "Incidents", icon: "bell" } as const),
  shows: incidents,
  columns: ["title", "severity", "known", "score", "seen", "source", "cause"],
  filters: ["severity", "known"],
} as const;

const plugin = (change: Partial<Extension> = {}) =>
  extension({
    definition: {
      ...{ kind: "extension", name: "incidents", apiVersion: 1, implementationVersion: "1.0.0" },
      ...{ needs, hosts: ["errors.example.com"] },
    },
    data: [incidents],
    page: page(needs, about),
    ...change,
  });

/* Why: Each address answers with another shape, and the contracts already check them. */
const json = (response: Response) => response.json() as ReturnType<typeof JSON.parse>;

type Person = "admin" | "member";
/* Security: What each person may see. The admin of this workspace has no access to "web". */
const SEES: Record<Person, string[]> = {
  admin: ["item:one", "item:two"],
  member: ["item:one", "item:web"],
};

export async function pageFixture(change: Partial<Extension> = {}) {
  const { db, close } = await tempStore();
  await seedWork(db);
  const installed: InstalledExtension = {
    ...{ package: PACKAGE, label: "Incidents", build: "one" },
    extension: plugin(change),
  };
  await storePlugin(
    db,
    {
      ...{ package: PACKAGE, version: "1.0.0", kind: "extension", id: "incidents", sha256: "one" },
      data: [{ name: "incidents", version: 1 }],
    } as never,
    new Uint8Array(),
    1,
  );
  const running = [installed];
  const starts = new Map<string, { kind: string; pluginId: string; problem: string | null }[]>();
  const sees = structuredClone(SEES);
  const own = createOwnExtensions(db, "unused", () => running);
  const route = createPluginPageRoute({ store: db, extensions: own, starts: () => starts });
  const send = async (person: Person, request: Request) =>
    (await route(request, {
      principal: { workspaceId: "w", userId: person, role: person },
      sessionIds: sees[person],
    }))!;
  const get = async (person: Person, path = "") => {
    const response = await send(
      person,
      new Request(`https://paws.example.test/api/plugin-pages${path}`),
    );
    return { status: response.status, body: await json(response) };
  };
  const data = (repository: string | null = "acme/app") =>
    own.pawsOf(
      installed,
      {
        ...{ workspaceId: "w", place: { repository }, values: {} },
        signal: AbortSignal.timeout(20_000),
      },
      [],
    ).data as NonNullable<ReturnType<typeof own.pawsOf>["data"]>;
  return { db: db as Db, close, running, starts, sees, own, send, get, data };
}
export type PageFixture = Awaited<ReturnType<typeof pageFixture>>;
