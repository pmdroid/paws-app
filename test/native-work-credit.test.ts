import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { throwawayEnvironment } from "../scripts/throwaway-environment";
import { runProof } from "./proofs/harness";
import scenario from "./proofs/native-work-credit";

const saved = { ...process.env };
const roots: string[] = [];
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("merged work started in Paws credits the starter's GitHub sign-in as co-author", async () => {
  const { root, env } = throwawayEnvironment();
  roots.push(root);
  const { PATH: _path, ...rest } = env;
  Object.assign(process.env, rest);
  const result = await runProof("native-work-credit", scenario, root);
  expect(result.assertions.filter((entry) => !entry.passed)).toEqual([]);
}, 240_000);
