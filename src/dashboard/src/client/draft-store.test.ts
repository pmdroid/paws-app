import { afterEach, expect, test } from "bun:test";
import { clearAllTextDrafts, readTextDraft, writeTextDraft } from "./draft-store";
import { setWorkspaceReader } from "./workspace-identity";

const target = {
  form: "answer",
  itemId: "item",
  targetId: "question",
  sessionId: "session",
  revision: "1",
  head: "head",
};
const state = new Map<string, string>();
const descriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
function tab() {
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => state.get(key) ?? null,
      setItem: (key: string, value: string) => state.set(key, value),
      removeItem: (key: string) => state.delete(key),
    },
  });
  setWorkspaceReader(JSON.stringify(["user", "workspace", "member"]));
}
afterEach(() => {
  clearAllTextDrafts();
  state.clear();
  setWorkspaceReader("");
  if (descriptor) Object.defineProperty(globalThis, "sessionStorage", descriptor);
  else Reflect.deleteProperty(globalThis, "sessionStorage");
});

test("private draft is scoped by identity and invalidated by changed revision", () => {
  tab();
  writeTextDraft(target, "private");
  expect(readTextDraft(target)).toBe("private");
  setWorkspaceReader(JSON.stringify(["other", "workspace", "member"]));
  expect(readTextDraft(target)).toBe("");
  setWorkspaceReader(JSON.stringify(["user", "workspace", "member"]));
  expect(readTextDraft({ ...target, revision: "2" })).toBe("");
  expect(readTextDraft(target)).toBe("");
  expect([...state.values()].join("")).not.toContain("private");
});

test("unverified identity and unbound question never write to session storage", () => {
  tab();
  writeTextDraft({ ...target, itemId: "" }, "unbound");
  setWorkspaceReader("");
  writeTextDraft(target, "unknown reader");
  expect([...state.values()].join("")).not.toContain("unbound");
  expect([...state.values()].join("")).not.toContain("unknown reader");
  setWorkspaceReader(JSON.stringify(["user", "workspace", "member"]));
  expect(readTextDraft(target)).toBe("");
});

test("discard and logout do not retain private text", () => {
  tab();
  writeTextDraft(target, "discard me");
  const other = { ...target, targetId: "other" };
  writeTextDraft(other, "keep me");
  writeTextDraft(target, null);
  expect(readTextDraft(target)).toBe("");
  expect(readTextDraft(other)).toBe("keep me");
  clearAllTextDrafts();
  expect(readTextDraft(other)).toBe("");
});
