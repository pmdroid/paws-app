import { join } from "node:path";
import plugin from "../packages/plugin-rule-suggestions/src";
import { bindWorkItemRepository, getJob, recordItemPullRequest, type Db } from "../src/db";
import { createProbeCollection } from "../src/probe-collector";
import type { ChangeComment, CodeHost, HostThread } from "../src/plugins";
import { policyFixtureRepo, tempHome } from "./helpers";
import { mockHelperModel } from "./mock-helper-model";
import { savePluginValues } from "./plugin-values";

export type Pull = {
  number: number;
  comments?: string[];
  thread?: string;
  onRead?: () => Promise<void>;
};
type Actor = { workspaceId: string; userId: string; repository: string };

const said = (id: string, body: string): ChangeComment => ({
  ...{ id, body, author: null, createdAt: 1 },
  kind: "conversation",
  url: "https://example.test/comment/" + id,
});

/* Why: The host answers only with merged pull requests and what people wrote on them. */
function mergedPulls(repository: string, pulls: readonly Pull[]) {
  const pull = (number: number) => pulls.find((entry) => entry.number === number)!;
  const threads = (number: number): HostThread[] => {
    const body = pull(number).thread;
    const at = { path: "src/a.ts", line: 1, resolved: true, outdated: false };
    return body ? [{ id: "t" + number, ...at, comments: [said("t" + number, body)] }] : [];
  };
  const host = {
    mergedSince: async () => ({
      known: true,
      value: pulls.map(({ number }) => ({
        change: { repository, number },
        title: "Change " + number,
        url: "https://example.test/pull/" + number,
        mergedAt: number,
      })),
    }),
    threads: {
      list: async (at: { number: number }) => ({ known: true, value: threads(at.number) }),
    },
    changes: {
      comments: async (at: { number: number }) => {
        const { comments = [], onRead } = pull(at.number);
        await onRead?.();
        return {
          state: "ready",
          value: comments.map((body, i) => said(at.number + "-" + i, body)),
        };
      },
    },
  };
  return host as unknown as Pick<CodeHost, "changes" | "mergedSince" | "threads">;
}

/* Why: One admin collects rules from `pulls` and AGENTS.md, which comes last, and keeps the one rule that cites `cites`. */
export async function ruleCollection(db: Db, actor: Actor, pulls: readonly Pull[]) {
  const { host, enable, answers, prompts } = mockHelperModel(db, actor.workspaceId);
  await enable();
  const suggestions = plugin();
  await savePluginValues(db, suggestions.definition, actor.workspaceId, { enabled: true });
  const repo = policyFixtureRepo(tempHome());
  await Bun.write(join(repo, "AGENTS.md"), "Keep the API independent of dashboard code.");
  const user = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
  for (const args of [
    ["add", "AGENTS.md"],
    [...user, "commit", "-qm", "Guidance"],
  ])
    if (Bun.spawnSync(["git", "-C", repo, ...args]).exitCode !== 0) throw new Error("git failed");
  const [owner, name] = actor.repository.split("/") as [string, string];
  const service = createProbeCollection({
    ...host,
    plugin: () => suggestions,
    pawsRoot: repo,
    clientId: async () => "",
    locate: () => ({
      repository: { owner, repo: name, remoteUrl: "" },
      local: { path: join(repo, ".git"), ref: "refs/heads/main" },
      codeHost: mergedPulls(actor.repository, pulls),
    }),
  });
  async function collect(cites: string) {
    const rule = { id: "api-boundary", decidable: true, summary: "Keep the API independent." };
    answers.push(JSON.stringify({ candidates: [{ ...rule, sources: [{ source: cites }] }] }));
    const reply = await service.start({ ...actor, action: "collect" });
    if (reply.status !== 202) throw new Error(JSON.stringify(reply.body));
    const job = (await getJob(db, (reply.body as { jobId: number }).jobId))!;
    await service.run(job.payload, new AbortController().signal, job.id);
  }
  async function keep() {
    const read = await service.start({ ...actor, action: "read" });
    const { collection } = read.body as { collection?: { id: string; revision: number } };
    if (!collection) throw new Error(JSON.stringify(read.body));
    const { id, revision } = collection;
    const kept = await service.start({
      ...{ ...actor, action: "keep", id, revision },
      keep: ["api-boundary"],
    });
    if (kept.status !== 200) throw new Error(JSON.stringify(kept.body));
    return (kept.body as { itemId: string }).itemId;
  }
  return { collect, keep, prompts };
}

/* Why: Paws binds an item's repository before it opens the pull request. */
export async function openedPull(db: Db, itemId: string, repository: string, pullNumber: number) {
  const [owner, repo] = repository.split("/") as [string, string];
  const remoteUrl = `https://github.com/${repository}.git`;
  await bindWorkItemRepository(db, itemId, { owner, repo, remoteUrl });
  await recordItemPullRequest(db, { itemId, pullNumber, pullUrl: null, openedAt: 1 });
}
