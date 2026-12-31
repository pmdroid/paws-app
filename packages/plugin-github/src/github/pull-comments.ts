import { acquireOperationToken } from "./auth/provider";
import type { GitHubTokenProvider } from "./auth/types";
import { repoApiPath } from "./client";
import type { GitHubClient } from "./types";

export type MergedPull = {
  number: number;
  title: string;
  url: string;
  mergedAt: string;
  mergeCommitSha: string | null;
};

type ReadInput = {
  client: GitHubClient;
  owner: string;
  repo: string;
  tokenProvider?: GitHubTokenProvider;
  appId?: string;
  installationId?: string;
  privateKeyPem?: string;
  signal?: AbortSignal;
};

const MAX_PAGES = 10;

export async function readRecentPullFeedback(input: ReadInput & { number: number }) {
  const token = await acquireOperationToken(input, "pr");
  return Promise.all(
    (["inline", "review", "conversation"] as const).map(async (source) => {
      const path = {
        inline: `/pulls/${input.number}/comments`,
        review: `/pulls/${input.number}/reviews`,
        conversation: `/issues/${input.number}/comments`,
      }[source];
      const sort = source === "inline" ? "&sort=created&direction=desc" : "";
      const readPage = async (page: number) => {
        const response = await input.client.request({
          method: "GET",
          path: repoApiPath(input.owner, input.repo, `${path}?per_page=100&page=${page}${sort}`),
          token,
          signal: input.signal,
        });
        if (response.status !== 200 || !Array.isArray(response.body))
          throw new Error(
            `GitHub PR #${input.number} ${source} read failed: status ${response.status}`,
          );
        return { entries: response.body as unknown[], link: response.link };
      };
      const first = await readPage(1);
      if (sort) return { source, entries: first.entries.slice(0, 100) };
      const last = Number(
        /<[^>]*[?&]page=(\d+)(?:&[^>]*)?>; rel="last"/.exec(first.link ?? "")?.[1] ?? 1,
      );
      const tail = last === 1 ? first.entries : (await readPage(last)).entries;
      const previous =
        last > 1 && tail.length < 100
          ? (last === 2 ? first : await readPage(last - 1)).entries
          : [];
      return { source, entries: [...previous, ...tail].slice(-100).reverse() };
    }),
  );
}

/* Invariant: `complete` is false when GitHub has more pages than Paws reads. */
export async function readMergedPullsSince(
  input: ReadInput & { since: Date },
): Promise<{ pulls: MergedPull[]; complete: boolean }> {
  const token = await acquireOperationToken(input, "pr");
  const since = input.since.getTime();
  const pulls: MergedPull[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    input.signal?.throwIfAborted();
    const query = new URLSearchParams({
      state: "closed",
      sort: "updated",
      direction: "desc",
      per_page: "100",
      page: String(page),
    });
    const listed = await input.client.request({
      method: "GET",
      path: repoApiPath(input.owner, input.repo, `/pulls?${query}`),
      token,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (listed.status !== 200 || !Array.isArray(listed.body))
      throw new Error(`GitHub pull request list failed: status ${listed.status}`);
    let older = false;
    for (const pull of listed.body as unknown[]) {
      const parsed = mergedPull(pull);
      const updated = Date.parse(field(pull, "updated_at") ?? "");
      if (Number.isFinite(updated) && updated < since) older = true;
      if (parsed && Date.parse(parsed.mergedAt) >= since) pulls.push(parsed);
    }
    if (older || listed.body.length < 100) return { pulls, complete: true };
  }
  return { pulls, complete: false };
}

function mergedPull(value: unknown): MergedPull | null {
  const number = (value as { number?: unknown } | null)?.number;
  const mergedAt = field(value, "merged_at");
  const url = field(value, "html_url");
  if (typeof number !== "number" || mergedAt === null || url === null) return null;
  return {
    number,
    title: field(value, "title") ?? "",
    url,
    mergedAt,
    mergeCommitSha: field(value, "merge_commit_sha"),
  };
}

function field(value: unknown, key: string): string | null {
  if (typeof value !== "object" || value === null) return null;
  const found = (value as Record<string, unknown>)[key];
  return typeof found === "string" ? found : null;
}
