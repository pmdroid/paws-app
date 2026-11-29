import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { throwawayEnvironment } from "../scripts/throwaway-environment";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import { runProof, type Proof } from "./proofs/harness";
import scenario from "./proofs/merge-repeated-failure";

const saved = { ...process.env };
const roots: string[] = [];
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function prove(name: string, proof: Proof) {
  const { root, env } = throwawayEnvironment();
  roots.push(root);
  const { PATH: _path, ...rest } = env;
  Object.assign(process.env, rest);
  const result = await runProof(name, proof, root);
  expect(result.assertions.filter((entry) => !entry.passed)).toEqual([]);
}

test("three identical merge failures in a row ask one question naming the error", async () => {
  await prove("merge-repeated-failure", scenario);
}, 240_000);

test("the third identical merge failure on the job's last attempt asks instead of failing", async () => {
  const failure = "Git process cleanup could not be verified";
  await prove("merge-repeated-failure-last-attempt", {
    ...scenario,
    gitFault: (args, state) =>
      state === "merge_queue" && args.join(" ") === "rev-parse refs/paws/upstream-main"
        ? failure
        : null,
    async run(proof) {
      await proof.delegate();
      const lastAttempt = () =>
        proof.store.run((q) =>
          q.exec(
            q.orm.update(q.t.job).set({ maxAttempts: 3 }).where(eq(q.t.job.queue, JOB_KIND.merge)),
          ),
        );
      await proof.waitFor(
        "the item asks or fails",
        async () => {
          await lastAttempt();
          return ["awaiting_input", "failed"].includes((await proof.itemState()) ?? "");
        },
        120_000,
      );
      const questions = proof.linear.questions;
      proof.expect(
        "the last attempt asks with the error instead of failing the item",
        (await proof.itemState()) === "awaiting_input" &&
          questions.length === 1 &&
          questions[0]!.body.includes(`3 times in a row with the same error: ${failure}`),
        { state: await proof.itemState(), questions },
      );
    },
  });
}, 240_000);
