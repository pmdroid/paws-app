import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { throwawayEnvironment } from "../scripts/throwaway-environment";
import { runProof, type Proof } from "./proofs/harness";
import lastAttempt from "./proofs/merge-last-attempt-question";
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
  await prove("merge-last-attempt-question", lastAttempt);
}, 240_000);
