import {
  getRunSteps,
  getTaskModeSteps,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  repositoryDescriptionsSteps,
  type Db,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import type { GitHubSnapshotReader } from "../github";
import { memberRepositoriesSteps } from "../improvements";
import { journal, journalCaught } from "../journal";
import { repositoryDescriptionLine, type RepositoryConfigReader } from "../repository-config";
import { HOST_TOOL_LIMITS } from "../runner-protocol";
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
  const ownName = own ? lower(`${own.owner}/${own.repo}`) : null;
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

/**
 * Joins Paws' own tools with `extra` ones, dropping extras from the end until the definitions fit
 * the runner's limits. Paws' tools are never dropped; `dropped` names the extras that were.
 */
export function joinWithinLimits(
  paws: HostTools | undefined,
  extra: HostTools | undefined,
  dropped: (names: string[]) => void,
): HostTools | undefined {
  const own = paws?.definitions ?? [];
  const taken = new Set(own.map((tool) => tool.name));
  const offered = (extra?.definitions ?? []).filter((tool) => !taken.has(tool.name));
  const kept = [...offered];
  const bytes = () => Buffer.byteLength(JSON.stringify([...own, ...kept]));
  while (
    kept.length &&
    (own.length + kept.length > HOST_TOOL_LIMITS.tools ||
      bytes() > HOST_TOOL_LIMITS.definitionBytes)
  )
    kept.pop();
  const names = (extra?.definitions ?? []).map((tool) => tool.name);
  const keptNames = new Set(kept.map((tool) => tool.name));
  if (keptNames.size < names.length) dropped(names.filter((name) => !keptNames.has(name)));
  return joinHostTools(paws, extra && { definitions: kept, call: extra.call });
}

export function repositoryGrant(options: {
  store: Db;
  reader: Pick<GitHubSnapshotReader, "resolve">;
  journal?: (line: string) => void;
}) {
  return async (runId: string, repository: string): Promise<{ commit: string } | null> => {
    try {
      const found = await options.store.run(function* (q) {
        const run = yield* getRunSteps(q, runId);
        const item = run && (yield* getWorkItemSteps(q, run.itemId));
        const listed = item && (yield* otherRepositoriesSteps(q, item));
        const name = listed?.names.find((entry) => lower(entry) === lower(repository));
        return item && name ? { itemId: item.id, name } : null;
      });
      if (!found) return null;
      const snapshot = await options.reader.resolve(found.name, null, AbortSignal.timeout(30_000));
      if (!snapshot) return null;
      (options.journal ?? journal)(
        `run repository-grant item=${found.itemId} run=${runId} repository=${found.name} commit=${snapshot.commit}`,
      );
      return { commit: snapshot.commit };
    } catch (error) {
      journalCaught(error, "loop.repositoryGrant", null, undefined, options.journal);
      return null;
    }
  };
}
