import { expect, test } from "bun:test";
import { BUNDLED_MODELS, bundledList, mergeModelsDev } from "./defaults";

test("bundled Codex models start with the newest and merge without duplicates", () => {
  const newest = ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra"];
  expect(bundledList().codex.slice(0, 3)).toEqual(newest);
  expect(BUNDLED_MODELS.codex.efforts.at(-1)).toBe("persistent");
  expect(BUNDLED_MODELS.claude.efforts).not.toContain("persistent");
  const models = Object.fromEntries([...newest, "gpt-7-nova"].map((id) => [id, { id }]));
  const codex = mergeModelsDev({ openai: { models } }).codex;
  expect(codex.slice(0, 3)).toEqual(newest);
  expect(codex.at(-1)).toBe("gpt-7-nova");
  expect(new Set(codex).size).toBe(codex.length);
});
