import { expect, test } from "bun:test";
import { remoteMemberCommit } from "./pull-head";
import type { GitHubClient } from "./types";

function repository(bodies: unknown[]) {
  const client: GitHubClient = {
    request: async () => ({ status: 200, body: bodies.shift() }),
  };
  const tokenProvider = { mode: "token" as const, tokenFor: async () => "fake-token" };
  return { owner: "acme", repo: "widgets", client, tokenProvider };
}

test("a remote member commit is on the branch and GitHub records the member, or its signed web-flow", async () => {
  const members = [{ id: 434505, login: "pmdroid" }];
  const webFlow = { id: 19864447, login: "web-flow" };
  const check = (
    contains: string,
    committer: { id: number; login: string },
    verified: boolean,
    who = members,
  ) =>
    remoteMemberCommit(
      {
        ...repository([
          { status: contains, commits: [] },
          { author: { id: 434505 }, committer, commit: { verification: { verified } } },
        ]),
        branch: "paws/item",
        sha: "b".repeat(40),
      },
      who,
    );
  expect(await check("ahead", webFlow, true)).toBe(true);
  expect(await check("identical", { id: 434505, login: "pmdroid" }, false)).toBe(true);
  expect(await check("ahead", webFlow, false)).toBe(false);
  expect(await check("diverged", webFlow, true)).toBe(false);
  expect(await check("ahead", { id: 7, login: "other" }, true)).toBe(false);
  expect(await check("ahead", webFlow, true, [])).toBe(false);
});
