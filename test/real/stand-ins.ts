import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createFakeGitHub } from "../../packages/plugin-github/src/github";
import { startWorkFromIssue } from "../../src/work-start";
import { copySeededRepo } from "../e2e-harness";
import { issue } from "../issue-flow-world";
import { gitForGitHub, gitHubOverFetch } from "../proofs/fixtures/github-over-fetch";
import { connectGitHub } from "../proofs/fixtures/standalone-github";
import { fixtureGitHub, type ProofContext } from "../proofs/harness";
import { publicRepository } from "./github";
import type { RealPaws } from "./paws";

const REPOSITORY = "acme/widgets";
const FOLDER = join(import.meta.dir, "repository");

/* Why: The files of the test repository, so a run without GitHub follows the same policy. */
export const repositoryFiles = Object.fromEntries(
  (readdirSync(FOLDER, { recursive: true }) as string[])
    .filter((path) => statSync(join(FOLDER, path)).isFile())
    .map((path) => [path, readFileSync(join(FOLDER, path), "utf8")]),
);

type Code = Pick<ProofContext, "github" | "origin">;

/* Why: A VM asks only Paws for code and GitHub's answers, so the stand-in can stay in this process.
 * Every other address keeps its real answer.
 */
export async function standInGitHub(root: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const origin = join(root, "origin.git");
  await copySeededRepo(repositoryFiles, origin);
  const pulls = createFakeGitHub();
  const code = { origin, github: fixtureGitHub({ pulls, origin, repository: REPOSITORY }) };
  const github = gitHubOverFetch(code, root);
  const realGit = gitForGitHub(root, origin);
  const native = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      (await github.answer(new URL(input instanceof Request ? input.url : String(input)), init)) ??
      (await native(input, init)),
    { preconnect: native.preconnect },
  );
  return {
    ...{ code, fields: github.fields },
    async stop() {
      globalThis.fetch = native;
      realGit();
      await github.stop();
    },
  };
}

/* Why: The same two steps that a person does in the dashboard: save the App, then choose its repository. */
export async function connectStandIn(
  { request, send, workspaceId }: RealPaws,
  fields: Record<string, string>,
) {
  await send("/api/workspaces/github-app", fields);
  const ask = (path: string) => request(path, { redirect: "manual" });
  await connectGitHub({ ask, send }, workspaceId);
}

/* Why: What a run needs in place of Linear's and GitHub's own answers. */
export function standInServices(
  { store, workspaceId, userId }: Pick<RealPaws, "store" | "workspaceId" | "userId">,
  { github, origin }: Code,
) {
  return {
    linear: {
      async start({ title, description }: { title: string; description: string }) {
        const work = issue("ACME-1", { owner: { workspaceId, userId } });
        const brief = { key: "ACME-1", title, description, labels: [] };
        await startWorkFromIssue(store, { ...work, brief });
        return work.issue.externalId;
      },
    },
    github: publicRepository(REPOSITORY, async (url) => {
      const { pathname, search } = new URL(url);
      const file = /\/contents\/(.+)$/.exec(pathname)?.[1];
      if (file)
        return new Response(Bun.spawnSync(["git", "-C", origin, "show", `main:${file}`]).stdout);
      const { body } = await github.client.request({
        ...{ method: "GET", path: pathname + search, token: "ghs_public", body: undefined },
      });
      return Response.json(body);
    }),
  };
}
