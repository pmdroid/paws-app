import { generateKeyPairSync } from "node:crypto";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../../src/core";
import { listJobs } from "../../src/db";
import { setJournalSink } from "../../src/journal";
import { ACME, type Proof } from "./harness";
import noCi from "./no-ci";

const installationId = "3161";

export default {
  covers: ["src/loop/orchestrator.ts"],
  summary:
    "An installation-token 404 holds startup and three merge attempts. Restoring the installation lets the item proceed.",
  noCi: true,
  githubApp: {
    appId: "1",
    installationId,
    privateKeyPem: generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString(),
  },
  agent: noCi.agent,
  async run(proof) {
    const lines: string[] = [];
    const restore = setJournalSink((line) => lines.push(line));
    const request = proof.github.client.request.bind(proof.github.client);
    let missingAtStart = true;
    let missing = true;
    let refusedAt = 0;
    let recovered = false;
    proof.github.client.request = async (input) => {
      if (input.path !== `/app/installations/${installationId}/access_tokens`)
        return request(input);
      const state = await proof.itemState();
      const merging = state === "merge_queue";
      if ((missingAtStart && state === "queued") || (missing && merging)) {
        refusedAt = Date.now();
        return { status: 404, body: { message: "Not Found" } };
      }
      recovered ||= merging;
      const { repositories, permissions } = input.body as {
        repositories: string[];
        permissions: Record<string, string>;
      };
      return {
        status: 201,
        body: {
          token: "proof-fake-token",
          expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
          repository_selection: "selected",
          repositories: [{ name: repositories[0], full_name: ACME.repository }],
          permissions,
        },
      };
    };

    try {
      await proof.start();
      const heldStart = async () =>
        (await listJobs(proof.store)).find(
          (job) =>
            job.queue === JOB_KIND.start &&
            job.status === "pending" &&
            refusedAt > 0 &&
            job.runAt >= refusedAt + 300_000,
        );
      await proof.waitFor("installation 404 parks startup", async () => !!(await heldStart()));
      const start = await heldStart();
      proof.expect(
        "the item stays queued and no agent or question starts during the fault",
        start !== undefined &&
          start.attempts === 0 &&
          (await proof.itemState()) === "queued" &&
          proof.launches.length === 0 &&
          (await proof.questions()).length === 0,
        start,
      );
      if (!start) return;
      missingAtStart = false;
      refusedAt = 0;
      await proof.store.run((q) =>
        q.exec(q.orm.update(q.t.job).set({ runAt: 0 }).where(eq(q.t.job.id, start.id))),
      );

      let jobId: number | undefined;
      for (let attempt = 1; attempt <= 3; attempt++) {
        const parked = async () =>
          (await listJobs(proof.store)).find(
            (job) =>
              job.queue === JOB_KIND.merge &&
              job.status === "pending" &&
              job.runAt >= refusedAt + 300_000 &&
              refusedAt > 0,
          );
        await proof.waitFor(
          `installation 404 on attempt ${attempt} parks the merge`,
          async () => !!(await parked()),
        );
        const job = await parked();
        jobId ??= job?.id;
        proof.expect(
          `attempt ${attempt} reschedules the same job for five minutes without spending an attempt`,
          job !== undefined &&
            job.id === jobId &&
            job.attempts === 0 &&
            job.runAt <= Date.now() + 300_000 &&
            (await proof.itemState()) === "merge_queue",
          job,
        );
        if (!job) return;
        if (attempt === 3) missing = false;
        refusedAt = 0;
        await proof.store.run((q) =>
          q.exec(q.orm.update(q.t.job).set({ runAt: 0 }).where(eq(q.t.job.id, job.id))),
        );
      }
      proof.expect(
        "age the Paws publication record",
        await proof.waitFor("publication is recorded", () => proof.ageCandidate()),
      );
      const merged = await proof.waitFor(
        "the item merges",
        async () => (await proof.itemState()) === "merged",
      );
      proof.expect(
        "the item starts and merges after token requests return 201",
        recovered && merged,
      );
      proof.expect(
        "nobody was asked",
        (await proof.questions()).length === 0,
        await proof.questions(),
      );
      const holds = lines.filter((line) =>
        line.includes("orchestrator.holdForMissingInstallation"),
      );
      proof.expect(
        "one journal entry names the installation",
        holds.length === 1 && holds[0]!.includes(`installation ${installationId} `),
        holds,
      );
    } finally {
      restore();
    }
  },
} satisfies Proof;
