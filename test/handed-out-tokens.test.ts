import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setJournalSink } from "../src/journal";
import { revokeHandedOutTokens } from "../src/runner-coordinator/handed-out-tokens";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

function listed(content: string) {
  const root = mkdtempSync(join(tmpdir(), "paws-handed-out-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "agent-read-tokens.json");
  writeFileSync(path, content, { mode: 0o600 });
  const lines: string[] = [];
  cleanup.push(setJournalSink((line) => void lines.push(line)));
  return { root, path, lines };
}

test("tokens that an earlier Paws gave to runners are revoked once, and their list goes", async () => {
  const { root, path, lines } = listed(JSON.stringify(["ghs_one", "ghs_two"]));
  const revoked: string[] = [];
  const revoke = async (token: string) => void revoked.push(token);
  await revokeHandedOutTokens(root, revoke);
  await revokeHandedOutTokens(root, revoke);
  expect(revoked).toEqual(["ghs_one", "ghs_two"]);
  expect(existsSync(path)).toBe(false);
  expect(lines.join("\n")).toContain("agent-read revoked=2 failed=0");
  expect(lines.join("\n")).not.toContain("ghs_");
});

test("a token GitHub doesn't revoke doesn't keep the others or the list", async () => {
  const { root, path, lines } = listed(JSON.stringify(["ghs_one", "ghs_two"]));
  const revoked: string[] = [];
  await revokeHandedOutTokens(root, async (token) => {
    if (token === "ghs_one") throw new Error("GitHub is down");
    revoked.push(token);
  });
  expect(revoked).toEqual(["ghs_two"]);
  expect(existsSync(path)).toBe(false);
  expect(lines.join("\n")).toContain("agent-read revoked=1 failed=1");
});

test("a damaged list goes too, and never stops Paws from starting", async () => {
  const { root, path } = listed("not json");
  const revoked: string[] = [];
  await revokeHandedOutTokens(root, async (token) => void revoked.push(token));
  expect(revoked).toEqual([]);
  expect(existsSync(path)).toBe(false);
});
