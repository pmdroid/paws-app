import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { throwawayEnvironment } from "../scripts/throwaway-environment";
import { LinearTaskAccess } from "../src/loop";
import { runProof, type Proof } from "./proofs/harness";
import answer from "./proofs/native-work-answer";
import artifact from "./proofs/native-work-artifact";
import merged from "./proofs/native-work-merged";
import plan from "./proofs/native-work-plan";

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
  expect(result.assertions.length).toBeGreaterThan(0);
}

test("work with no issue saved as an answer ends with its response on the Paws session and no pull request", async () => {
  await prove("native-work-answer", answer);
}, 240_000);

test("work with no issue saved as an artifact ends with its deliverable on the Paws session and no pull request", async () => {
  await prove("native-work-artifact", artifact);
}, 240_000);

test("work with no issue saved as a plan ends with the plan on the Paws session and no pull request", async () => {
  await prove("native-work-plan", plan);
}, 240_000);

test("work with no issue saved as code still opens a pull request with Linear task modes on", async () => {
  await prove("native-work-merged", { ...merged, linearTaskModes: true });
}, 240_000);

test("work with no issue saved as code opens a pull request while Linear is connected", async () => {
  await prove("native-work-merged", {
    ...merged,
    linearTaskModes: true,
    linearAccess: (db) =>
      new LinearTaskAccess(db, {
        access: null,
        lifecycle: null,
        oauthClientId: null,
        appUserId: null,
        stopSession: function* () {},
      }),
  });
}, 240_000);
