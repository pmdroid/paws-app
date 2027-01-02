import { expect, test } from "bun:test";
import type { z } from "zod";
import type { NotebookChangeRow, NotebookEntryRow, NotebookOrigin } from "../db";
import { send } from "../http-contract";
import type { ForgetEntry } from "./forget";
import { notebookContracts as routes, type Notebook } from "./index";

type Reply<N extends keyof typeof routes> = z.infer<(typeof routes)[N]["responses"][200]>;
type Matches<Expected, Actual extends Expected> = Actual;
type Scope = { kind: "repository" | "project" | "user"; id: string };
type Label = { item: string | null; actor: string | null };
type Read = Scope &
  Omit<Notebook, "entries" | "expired"> & {
    entries: (Omit<NotebookEntryRow, "workspaceId" | "scopeKind" | "scopeId" | "createdAt"> & {
      expired: boolean;
    })[];
    origins: { by: NotebookOrigin; label: string }[];
    changes: (Pick<
      NotebookChangeRow,
      "id" | "entryId" | "action" | "before" | "after" | "beforeMeta" | "afterMeta" | "at"
    > &
      Label & { undoable: boolean })[];
  };
type Preview = { revision: number; entries: (Omit<ForgetEntry, "others"> & { others: Label[] })[] };
export type NotebookReplies = [
  Matches<{ notebooks: (Scope & { name: string; size: number; limit: number })[] }, Reply<"list">>,
  Matches<Read, Reply<"read" | "edits" | "forget" | "undo">>,
  Matches<Preview, Reply<"preview">>,
];

const scope = { kind: "repository", id: "acme/app", size: 3, limit: 100 } as const;
const meta = {
  tier: "episodic",
  triggers: ["build"],
  scopeGlobs: ["src/**"],
  expiresAt: 42,
  expiresNote: "release",
} as const;
const by = { itemId: "item" };
const notebook = {
  ...scope,
  revision: 2,
  episodicSize: 3,
  episodicLimit: 100,
  entries: [{ id: "entry", body: "bun", updatedAt: 10, expired: false, ...meta }],
  origins: [{ by, label: "Issue" }],
  changes: [
    {
      id: "change",
      entryId: "entry",
      action: "patch",
      before: "npm",
      after: "bun",
      beforeMeta: meta,
      afterMeta: meta,
      item: "Issue",
      actor: "User",
      at: 10,
      undoable: true,
    },
  ],
};
const examples = {
  list: { notebooks: [{ ...scope, name: "app" }] },
  read: notebook,
  edits: notebook,
  undo: notebook,
  forget: notebook,
  preview: {
    by,
    revision: 2,
    entries: [
      {
        id: "entry",
        lineage: "mixed",
        body: "bun",
        others: [{ item: "Issue", actor: "User" }],
        earlier: "npm",
      },
    ],
  },
};
for (const key of Object.keys(examples) as (keyof typeof examples)[]) {
  test(`notebook ${key} retains all fields`, async () => {
    expect(await send(routes[key], 200, examples[key]).json()).toEqual(examples[key]);
  });
}
test("a refused notebook edit keeps the operation and current notebook", async () => {
  const fault = { code: "too_long" as const, line: "Too long", size: 1_200, limit: 1_000 };
  const conflict = { error: "operation 2: Too long", fault, notebook, operation: 2 };
  expect(await send(routes.edits, 409, conflict).json()).toEqual(conflict);
});
