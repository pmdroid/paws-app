import { expect, test } from "bun:test";
import { resolveModelFamily } from "./index";

const codex = [
  "gpt-5.6-sol",
  "gpt-6-sol",
  "gpt-6.1-sol",
  "gpt-6.2-sol",
  "gpt-6-astra",
  "gpt-6.2-astra",
  "gpt-5.6-luna",
  "gpt-6-luna",
  "gpt-5.6-terra",
  "gpt-6.1-terra",
];

test.each([
  ["sol", "gpt-6.2-sol"],
  ["astra", "gpt-6.2-astra"],
  ["luna", "gpt-6-luna"],
  ["terra", "gpt-6.1-terra"],
  ["SoL", "gpt-6.2-sol"],
  ["gpt-6.1-sol", "gpt-6.1-sol"],
  ["nova", "nova"],
])("resolves %s to %s", (family, id) => {
  expect(resolveModelFamily(family, codex)).toBe(id);
});

test("prefers an exact alias and compares numeric version components", () => {
  expect(resolveModelFamily("opus", ["sonnet", "opus", "claude-5.5-opus"])).toBe("opus");
  expect(resolveModelFamily("sol", ["gpt-6.2-sol", "gpt-6.11.0-Sol", "gpt-6.10-sol"])).toBe(
    "gpt-6.11.0-Sol",
  );
  expect(resolveModelFamily("sol", ["gpt-6-sol", "gpt-6.0.1-sol"])).toBe("gpt-6.0.1-sol");
  expect(resolveModelFamily("s.l", codex)).toBe("s.l");
});
