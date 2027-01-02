import { FakeClock } from "../../src/core";
import { getPolicyOutage, listWaitsSteps, syncSteps } from "../../src/db";
import { createRepositoryReader } from "../../src/git";
import {
  readMirrorRepositoryConfig,
  type RepositoryConfigReader,
} from "../../src/repository-config";
import { seed } from "../pglite-fixtures";
import { workspaceWithRunners } from "../runner-slot-fixture";
import type { TestIssue } from "../start-work";
import { fixtureRepositoryConfig } from "../fixture-agents";
import { ACME, ACME_B, type Proof } from "./harness";

const clock = new FakeClock(Date.now());
let runnerId: string;
let readConfig: RepositoryConfigReader;

export default {
  covers: ["src/loop/orchestrator.ts", "src/repository-config/read.ts"],
  summary: "Admission respects repository config rate limits and expires abandoned waits.",
  clock,
  readRepositoryConfig: (repo) => readConfig(repo),
  itemRunners: (_q, _id, profile) =>
    syncSteps(() => ({
      repository: ACME.repository,
      agent: profile.agent,
      agentLabel: profile.agent,
      model: profile.model ?? null,
      runners: [{ id: runnerId, name: "test", rejection: null, hostConfig: null }],
    })),
  agent: () => [],
  async run(proof) {
    const { pair } = await workspaceWithRunners(proof.store);
    runnerId = await pair("test");
    await seed(proof.store, (q) => q.orm.delete(q.t.workspaceRepository));
    let status = 429;
    let reads = 0;
    readConfig = (repo) =>
      readMirrorRepositoryConfig(
        repo,
        createRepositoryReader({
          locate: () => ({ access: proof.remote, repository: ACME.repository }),
        }),
      );
    proof.remote.gitAccess = async () => {
      reads++;
      return {
        state: "unavailable",
        message: `HTTP ${status}`,
        ...(status === 429 ? { retryAt: Date.now() + 60_000 } : {}),
      };
    };
    const waitsFor = (issue: TestIssue, message: string) =>
      proof.waitFor(`${issue.identifier} waits for ${message}`, async () => {
        const id = (await proof.item(issue))?.id;
        const waits = id ? await proof.store.run((q) => listWaitsSteps(q, [id])) : [];
        return waits.some(({ line }) => line?.includes(message));
      });
    await proof.start();
    if (!(await waitsFor(ACME, "HTTP 429"))) throw new Error("The first read never failed");
    await proof.cancelIssue();
    await proof.waitFor(
      "the first issue is cancelled",
      async () => (await proof.itemState()) === "cancelled",
    );
    const before = reads;
    clock.advance(1_000);
    await proof.start(ACME_B);
    await proof.waitFor("the second issue is queued", async () => !!(await proof.item(ACME_B)));
    for (let pass = 0; pass < 3; pass++) await proof.dispatch();
    proof.expect(
      "admission for a new issue makes no read during Retry-After",
      reads === before && (await proof.itemState(ACME_B)) === "queued",
      reads,
    );
    status = 500;
    clock.advance(31 * 60_000);
    proof.expect(
      "a fresh failure after the abandoned wait starts a new wait without an outage",
      (await waitsFor(ACME_B, "HTTP 500")) &&
        reads > before &&
        (await getPolicyOutage(proof.store, ACME.repository)) === null,
      reads,
    );
    const failed = reads;
    clock.advance(61_000);
    proof.expect(
      "the waiting issue reads the file again by itself",
      await proof.waitFor("another read", () => reads > failed),
      reads,
    );
    let stalls = 0;
    readConfig = async () => {
      stalls++;
      throw new Error("Git took too long to answer.");
    };
    for (let pass = 1; pass <= 18; pass++) {
      clock.advance(121_000);
      await proof.waitFor(`stalled read ${pass}`, async () => {
        await proof.dispatch();
        return stalls >= pass;
      });
    }
    proof.expect(
      "reads that keep stalling for over 30 minutes only make the issue wait",
      (await waitsFor(ACME_B, "Could not read `.agents/paws.yaml`")) &&
        (await proof.itemState(ACME_B)) === "queued" &&
        (await proof.questions()).length === 0 &&
        (await getPolicyOutage(proof.store, ACME.repository)) === null,
      stalls,
    );
    readConfig = fixtureRepositoryConfig;
    clock.advance(4 * 60_000);
    proof.expect(
      "the next read that works starts the issue",
      await proof.waitFor("the first turn", () => proof.launches.length === 1),
    );
  },
} satisfies Proof;
