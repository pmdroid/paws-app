import { FakeClock, JOB_KIND } from "../../src/core";
import { getPolicyOutage, listJobs, syncSteps } from "../../src/db";
import { createGitHubGitReader } from "../../src/github";
import {
  readMirrorRepositoryConfig,
  type RepositoryConfigReader,
} from "../../src/repository-config";
import { seed } from "../pglite-fixtures";
import { workspaceWithRunners } from "../runner-slot-fixture";
import { ACME, ACME_B, type Proof } from "./harness";

const clock = new FakeClock(Date.now());
let runnerId: string;
let readConfig: RepositoryConfigReader;

export default {
  covers: ["src/loop/orchestrator.ts", "src/repository-config/read.ts"],
  summary: "Admission respects repository config rate limits and expires abandoned waits.",
  clock,
  secondIssue: true,
  readRepositoryConfig: (repo) => readConfig(repo),
  itemRunners: (_q, _id, profile) =>
    syncSteps(() => ({
      repository: ACME.repository,
      agent: profile.agent,
      model: profile.model ?? null,
      runners: [{ id: runnerId, name: "test", rejection: null, hostConfig: null }],
    })),
  agent: () => [],
  async run(proof) {
    const { pair } = await workspaceWithRunners(proof.store);
    runnerId = await pair("test", 2, null);
    await seed(proof.store, (q) => q.orm.delete(q.t.workspaceRepository));
    let status = 429;
    let reads = 0;
    const client = {
      request: async () => {
        reads++;
        return { status, body: {}, retryAfterMs: status === 429 ? 60_000 : undefined };
      },
    };
    readConfig = (repo) =>
      readMirrorRepositoryConfig(
        repo,
        createGitHubGitReader({
          locate: () => ({
            owner: "acme",
            repo: "widgets",
            client,
            tokenProvider: { mode: "token", tokenFor: async () => "proof-fake-token" },
          }),
        }),
      );
    const waitForRetry = () =>
      proof.waitFor("a config retry is queued", async () =>
        (await listJobs(proof.store)).some(
          (job) =>
            job.queue === JOB_KIND.start && job.status === "pending" && job.runAt > clock.now(),
        ),
      );
    await proof.delegate();
    if (!(await waitForRetry())) throw new Error("The first config retry was never queued");
    await proof.cancelInLinear();
    await proof.waitFor(
      "the first issue is cancelled",
      async () => (await proof.itemState()) === "cancelled",
    );
    const before = reads;
    clock.advance(1_000);
    await proof.delegate(ACME_B);
    proof.expect(
      "admission for a new issue makes no GitHub read during Retry-After",
      (await waitForRetry()) && reads === before,
      reads,
    );
    status = 500;
    clock.advance(31 * 60_000);
    proof.expect(
      "a fresh failure after the abandoned wait starts a new backoff without an outage",
      (await waitForRetry()) &&
        reads > before &&
        (await getPolicyOutage(proof.store, ACME.repository)) === null &&
        (await listJobs(proof.store)).some(
          (job) => job.status === "pending" && job.runAt === clock.now() + 15_000,
        ),
      reads,
    );
  },
} satisfies Proof;
