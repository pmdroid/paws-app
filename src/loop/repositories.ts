import {
  getRunSteps,
  getTaskModeSteps,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  repositoryDescriptionsSteps,
  memberRepositoriesSteps,
  type Db,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { repositoryIdOf } from "../core";
import { journal, journalCaught } from "../journal";
import type { CodeHost } from "../plugins";
import { repositoryDescriptionLine, type RepositoryConfigReader } from "../repository-config";
import { delegatorSteps, type HostTools } from "./linear-tools";

export const REPOSITORY_PAGE = 100;

const lower = (name: string) => name.toLowerCase();

function* otherRepositoriesSteps(
  q: Q,
  item: WorkItemRecord,
): Steps<{ workspaceId: string; names: string[] } | null> {
  const mode = yield* getTaskModeSteps(q, item.id);
  if (mode !== null && mode !== "code") return null;
  const member = yield* delegatorSteps(q, item);
  if (!member) return null;
  const own = yield* getWorkItemRepositorySteps(q, item.id);
  const ownName = own ? lower(repositoryIdOf(own)) : null;
  const names = (yield* memberRepositoriesSteps(q, member.workspaceId, member.userId))
    .filter((name) => lower(name) !== ownName)
    .sort((a, b) => (lower(a) < lower(b) ? -1 : lower(a) > lower(b) ? 1 : 0));
  return { workspaceId: member.workspaceId, names };
}

async function repositoryPage(
  store: Db,
  item: WorkItemRecord,
  readConfig?: RepositoryConfigReader,
  after?: string,
) {
  const page = await store.run(function* (q) {
    const found = yield* otherRepositoriesSteps(q, item);
    if (!found) return null;
    const start = after ? found.names.findIndex((name) => lower(name) > lower(after)) : 0;
    const names = start < 0 ? [] : found.names.slice(start, start + REPOSITORY_PAGE);
    const described = new Map(
      (yield* repositoryDescriptionsSteps(q, found.workspaceId, names)).map((row) => [
        lower(row.repository),
        row.text,
      ]),
    );
    const more = start >= 0 && start + REPOSITORY_PAGE < found.names.length;
    return { names, described, next: more ? names.at(-1)! : null };
  });
  if (!page) return null;
  const lines = await Promise.all(
    page.names.map((name) =>
      repositoryDescriptionLine(name, page.described.get(lower(name)), readConfig),
    ),
  );
  return { lines, next: page.next };
}

const nextLine = (next: string | null) =>
  next
    ? [`More: list_repositories with after: "${next}" returns the next ${REPOSITORY_PAGE}.`]
    : [];

export async function repositoryNote(
  store: Db,
  item: WorkItemRecord,
  readConfig?: RepositoryConfigReader,
): Promise<string | null> {
  const page = await repositoryPage(store, item, readConfig);
  if (!page?.lines.length) return null;
  return [
    "Other repositories you may read, from the person who delegated this issue:",
    ...page.lines,
    ...nextLine(page.next),
    "Add one with add_repository, at most 5 per run. They are read-only copies beside the checkout. A change to another repository needs its own issue.",
  ].join("\n");
}

export async function repositoryTools(
  store: Db,
  item: WorkItemRecord,
  readConfig?: RepositoryConfigReader,
): Promise<HostTools | undefined> {
  const first = await repositoryPage(store, item);
  if (!first?.lines.length) return undefined;
  return {
    definitions: [
      {
        name: "list_repositories",
        description: `List up to ${REPOSITORY_PAGE} repositories available to add_repository. Use after to request the next page.`,
        inputSchema: {
          type: "object",
          properties: {
            after: {
              type: "string",
              description:
                "The last owner/name returned on the previous page. Omit for the first page.",
            },
          },
          additionalProperties: false,
        },
      },
    ],
    async call(name, args) {
      if (name !== "list_repositories") return { text: `Unknown tool ${name}.`, isError: true };
      const after = typeof args["after"] === "string" ? args["after"] : undefined;
      const page = await repositoryPage(store, item, readConfig, after).catch(() => null);
      if (!page) return { text: "Paws could not list repositories.", isError: true };
      return {
        text: [...page.lines, ...nextLine(page.next)].join("\n") || "No more repositories.",
      };
    },
  };
}

export function joinHostTools(...sets: (HostTools | undefined)[]): HostTools | undefined {
  const present = sets.filter((set): set is HostTools => !!set?.definitions.length);
  if (present.length < 2) return present[0];
  return {
    definitions: present.flatMap((set) => [...set.definitions]),
    async call(name, args) {
      const owner = present.find((set) => set.definitions.some((tool) => tool.name === name));
      return owner ? owner.call(name, args) : { text: `Unknown tool ${name}.`, isError: true };
    },
  };
}

function* listedRepositorySteps(q: Q, runId: string, repository: string) {
  const run = yield* getRunSteps(q, runId);
  const item = run && (yield* getWorkItemSteps(q, run.itemId));
  const listed = item && (yield* otherRepositoriesSteps(q, item));
  const name = listed?.names.find((entry) => lower(entry) === lower(repository));
  return item && name ? { itemId: item.id, name } : null;
}

export const listedRepository = (store: Db) => async (runId: string, repository: string) =>
  (await store.run((q) => listedRepositorySteps(q, runId, repository)))?.name ?? null;

export function repositoryGrant(options: {
  store: Db;
  codeHost(repository: string): Pick<CodeHost, "files"> | null;
  journal?: (line: string) => void;
}) {
  return async (runId: string, repository: string): Promise<{ commit: string } | null> => {
    try {
      const found = await options.store.run((q) => listedRepositorySteps(q, runId, repository));
      if (!found) return null;
      const main = await options
        .codeHost(found.name)
        ?.files.resolve(found.name, null, { signal: AbortSignal.timeout(30_000) });
      if (main?.state !== "ready") return null;
      const { commit } = main.value;
      (options.journal ?? journal)(
        `run repository-grant item=${found.itemId} run=${runId} repository=${found.name} commit=${commit}`,
      );
      return { commit };
    } catch (error) {
      journalCaught(error, "loop.repositoryGrant", null, undefined, options.journal);
      return null;
    }
  };
}
