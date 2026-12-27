import { expect, test } from "bun:test";
import { matchingAccounts } from "./account-route";

test.each(["claude", "codex"])("%s freezes the model before excluding a busy binding", (agent) => {
  const x = "example/model:free";
  const y = "example/model:other";
  const account = (id: string, position: number, modelPin: string | null) => ({
    id,
    agent,
    position,
    modelPin,
    signInMethod: modelPin ? "openrouter" : "api-key",
  });
  const a = account("A", 1, x);
  const b = account("B", 2, y);
  const c = account("C", 3, x);
  const native = account("native", 4, null);
  const all = [native, c, b, a];
  const idle = (ids: string[] | null) => ids?.filter((id) => id !== "A");
  expect(idle(matchingAccounts(all))).toEqual(["C"]);
  expect(idle(matchingAccounts([a, b, native]))).toEqual([]);
  expect(idle(matchingAccounts(all, x, "A"))).toEqual([]);
  expect(matchingAccounts(all, y, "A")).toEqual([]);
  expect(matchingAccounts(all, x, "native")).toEqual([]);
  expect(matchingAccounts(all, y)).toEqual(["B"]);
  expect(matchingAccounts(all, null, "native")).toEqual(["native"]);
  expect(matchingAccounts(all, "unknown")).toEqual([]);
  expect(matchingAccounts([native, { ...a, modelPin: null }])).toEqual([]);
  expect(matchingAccounts([native])).toBeNull();
});
