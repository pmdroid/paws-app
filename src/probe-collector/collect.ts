import { z } from "zod";
import { ensureBareMirror, git, resolveStartRef } from "../acp";
import { hostAddress, repositoryIdOf, type RepositoryBinding } from "../core";
import { readyValue } from "../git";
import { callHelper, type HelperHost } from "../helper-models";
import type {
  CodeHost,
  MergedChange,
  ReviewExample,
  RuleSource,
  RuleSuggestions,
} from "../plugins";
import type { Collection } from "./http-contracts";

const replySchema = z.object({
  candidates: z.array(
    z.object({
      id: z.string(),
      summary: z.string(),
      decidable: z.boolean(),
      reason: z.string().optional(),
      sources: z.array(
        z.object({
          source: z.string(),
          line: z.number().int().positive().optional(),
          quote: z.string().optional(),
        }),
      ),
      breaks: z
        .array(
          z.union([
            z.object({ commit: z.string().regex(/^[0-9a-f]{7,64}$/i) }),
            z.object({ pull: z.number().int().positive() }),
          ]),
        )
        .optional(),
    }),
  ),
});

export type Located = {
  repository: RepositoryBinding;
  networkGit?: (args: string[]) => Promise<string>;
  codeHost?: Pick<CodeHost, "changes" | "mergedSince" | "threads">;
  local?: { path: string; ref: string };
};
type CollectOptions = Located & {
  id: string;
  workspaceId: string;
  host: HelperHost;
  pawsRoot: string;
  plugin: RuleSuggestions;
  authorize: () => Promise<void>;
  /* Security: The outside work items behind pull requests, by number. null is a pull request whose items the admin can't see. */
  outsideItems: (pullNumbers: number[]) => Promise<ReadonlyMap<number, string[] | null>>;
  examples: ReviewExample[];
  signal: AbortSignal;
};
const DAY = 86_400_000;

/* Security: The rule suggestions page shows its text, so nothing from inside Paws goes in it. */
export class CollectionRefused extends Error {}

async function mergedChanges(host: Located["codeHost"], repository: string, signal: AbortSignal) {
  if (!host?.mergedSince) return [];
  const now = Date.now();
  for (let window = 90 * DAY; ; window /= 2) {
    const merged = await host.mergedSince(repository, now - window, { signal });
    if (merged.known) return merged.value;
    if (merged.retryAt !== undefined || window < 2 * DAY)
      throw new Error("Cannot read merged changes.");
  }
}

async function approvedSources(input: CollectOptions) {
  const { repository: binding, plugin, codeHost, signal, local } = input;
  const repository = repositoryIdOf(binding);
  const mirror =
    local ??
    (await ensureBareMirror({
      ...binding,
      pawsRoot: input.pawsRoot,
      networkGit: input.networkGit,
    }));
  const ref = local?.ref ?? (await resolveStartRef(mirror.path, "origin/main"));
  if (!ref) throw new Error("The repository has no default branch.");
  const read = (...args: string[]) => git(["--git-dir", mirror.path, ...args]);
  const main = (await read("rev-parse", ref + "^{commit}")).trim();
  const pulls: Omit<RuleSource, "id">[] = [];
  const changes = new Map<number, MergedChange>();
  const merged = await mergedChanges(codeHost, repository, signal);
  const outside = await input.outsideItems(merged.map(({ change }) => change.number));
  if (codeHost)
    for (const pull of merged) {
      signal.throwIfAborted();
      const { change, title, url } = pull;
      if (outside.get(change.number) === null) continue;
      changes.set(change.number, pull);
      const comments = readyValue(await codeHost.changes.comments(change, { signal }));
      const threads = await codeHost.threads?.list(change, { signal });
      if (threads && !threads.known) throw new Error("Cannot read review threads.");
      pulls.push(
        ...plugin.pulls({
          number: change.number,
          title,
          url,
          comments,
          threads: threads?.value ?? [],
        }),
      );
    }
  const docs: Omit<RuleSource, "id">[] = [];
  const paths = (await read("ls-tree", "-r", "-z", "--name-only", main)).split("\0").sort();
  for (const path of paths) {
    if (
      path !== "AGENTS.md" &&
      path !== "CLAUDE.md" &&
      !(path.startsWith("docs/") && path.endsWith(".md")) &&
      !/^\.agents\/skills\/.+\/SKILL\.md$/.test(path)
    )
      continue;
    signal.throwIfAborted();
    const source = plugin.document(
      path,
      local ? path : (hostAddress("file", { repository, commit: main, path }) ?? path),
      await read("show", main + ":" + path),
    );
    if (source) docs.push(source);
  }
  return { main, changes, outside, sources: plugin.sources(pulls, input.examples, docs) };
}

export async function collectProbes(
  input: CollectOptions,
): Promise<{ collection: Collection; itemIds: string[] }> {
  const { plugin, workspaceId, signal, id, codeHost } = input;
  const { main, changes, outside, sources } = await approvedSources(input);
  const repository = repositoryIdOf(input.repository);
  let take = sources.length;
  while (take > 0) {
    const { prompt, included, omitted } = plugin.prompt(repository, sources, take);
    if (!included.length) break;
    if (prompt.length > 400_000 || included.length > take) throw new Error("Invalid prompt size.");
    signal.throwIfAborted();
    await input.authorize();
    const result = await callHelper(input.host, {
      workspaceId,
      purpose: "probe_distill",
      prompt,
      schema: replySchema,
      signal,
    });
    if ("reason" in result) {
      if (result.reason !== "context-limit")
        throw new CollectionRefused(`Rule suggestion failed (${result.reason}).`);
      take = Math.floor(included.length / 2);
      continue;
    }
    const candidates = plugin.candidates(result.answer, included);
    const commits = new Map<number, string | null>();
    if (codeHost)
      for (const rule of candidates)
        for (const broken of rule.breaks) {
          if (!("pull" in broken) || commits.has(broken.pull)) continue;
          const pull = changes.get(broken.pull);
          if (pull)
            commits.set(
              broken.pull,
              readyValue(await codeHost.changes.read(pull.change, { signal }))?.mergeCommit ?? null,
            );
        }
    for (const rule of candidates)
      rule.breaks = rule.breaks.map((broken) => {
        const commit = "pull" in broken && commits.get(broken.pull);
        return commit ? { commit } : broken;
      });
    return {
      collection: {
        id,
        main,
        candidates,
        included: included.length,
        omitted,
        collectedAt: Date.now(),
      },
      // Security: A helper can use any source in any suggestion, so the rules keep every included pull request's items.
      itemIds: [
        ...new Set(
          included.flatMap((s) => [
            ...(s.itemIds ?? []),
            ...((s.pull !== undefined && outside.get(s.pull)) || []),
          ]),
        ),
      ],
    };
  }
  if (sources.length) throw new CollectionRefused("Rule suggestion failed (context-limit).");
  return {
    collection: { id, main, candidates: [], included: 0, omitted: 0, collectedAt: Date.now() },
    itemIds: [],
  };
}
