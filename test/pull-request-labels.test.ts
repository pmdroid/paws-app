import { expect, test } from "bun:test";
import { pullRequestDraftKey } from "../src/closeout-spec";
import { addPullRequestLabels, type GitHubClient } from "../packages/plugin-github/src/github";
import { RunnerEventSchema } from "../src/runner-protocol";

function labelRepository(names: string[], onPull: string[]) {
  const ids = new Map(names.map((name, index) => [name, `LA_${index}`]));
  const calls: { method: string; path: string; query?: string }[] = [];
  const client: GitHubClient = {
    async request(input) {
      const body = input.body as { query: string; variables: Record<string, unknown> };
      calls.push({ method: input.method, path: input.path, query: body?.query });
      if (input.path !== "/graphql") return { status: 404, body: {} };
      if (body.query.startsWith("query PullRequestLabels")) {
        const repository: Record<string, unknown> = { pullRequest: { id: "PR_1" } };
        for (let index = 0; index < 10; index += 1) {
          if (body.variables[`i${index}`] !== true) continue;
          const id = ids.get(String(body.variables[`l${index}`]));
          repository[`l${index}`] = id ? { id } : null;
        }
        return { status: 200, body: { data: { repository } } };
      }
      const added = body.variables.labels as string[];
      for (const [name, id] of ids)
        if (added.includes(id) && !onPull.includes(name)) onPull.push(name);
      return { status: 200, body: { data: { addLabelsToLabelable: { clientMutationId: null } } } };
    },
  };
  return { client, calls };
}

const target = (client: GitHubClient, labels: string[]) => ({
  owner: "acme",
  repo: "widgets",
  number: 1,
  labels,
  client,
  tokenProvider: { mode: "token" as const, tokenFor: async () => "fake-token" },
});

test("a pull_request event carries at most 10 one-line labels, deduplicated in order", () => {
  const event = (labels: unknown) =>
    RunnerEventSchema.safeParse({ type: "pull_request", title: "T", body: "B", labels });
  const parsed = event(["backport:skip", "bug", "backport:skip"]);
  expect(parsed.success && parsed.data.type === "pull_request" && parsed.data.labels).toEqual([
    "backport:skip",
    "bug",
  ]);
  expect(event(Array.from({ length: 11 }, (_, index) => `l${index}`)).success).toBe(false);
  expect(event([""]).success).toBe(false);
  expect(event(["a\nb"]).success).toBe(false);
  expect(event(["x".repeat(51)]).success).toBe(false);
  const old = RunnerEventSchema.parse({ type: "pull_request", title: "T", body: "B" });
  expect("labels" in old).toBe(false);
});

test("drafts that differ only in labels have different keys", () => {
  const draft = { title: "T", body: "B" };
  expect(pullRequestDraftKey({ ...draft, labels: ["a"] })).not.toBe(pullRequestDraftKey(draft));
  expect(pullRequestDraftKey({ ...draft, labels: ["a"] })).not.toBe(
    pullRequestDraftKey({ ...draft, labels: ["b"] }),
  );
  expect(pullRequestDraftKey({ ...draft, labels: [] })).toBe(pullRequestDraftKey(draft));
});

test("labels are looked up and added, a missing one is skipped and none is created or removed", async () => {
  const onPull = ["ci"];
  const github = labelRepository(["ci", "bug", "backport:skip"], onPull);
  expect(await addPullRequestLabels(target(github.client, ["bug", "nope"]))).toEqual({
    added: ["bug"],
    missing: ["nope"],
  });
  expect(onPull).toEqual(["ci", "bug"]);
  expect(await addPullRequestLabels(target(github.client, ["bug", "backport:skip"]))).toEqual({
    added: ["bug", "backport:skip"],
    missing: [],
  });
  expect(onPull).toEqual(["ci", "bug", "backport:skip"]);
  expect(github.calls.every((call) => call.method === "POST" && call.path === "/graphql")).toBe(
    true,
  );
  expect(github.calls.map((call) => call.query?.split("(")[0])).toEqual([
    "query PullRequestLabels",
    "mutation AddPullRequestLabels",
    "query PullRequestLabels",
    "mutation AddPullRequestLabels",
  ]);
});

test("only missing labels make one lookup and no add", async () => {
  const github = labelRepository([], []);
  expect(await addPullRequestLabels(target(github.client, ["nope"]))).toEqual({
    added: [],
    missing: ["nope"],
  });
  expect(github.calls).toHaveLength(1);
});
