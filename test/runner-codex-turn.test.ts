import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  agentAccountTurn,
  runnerAgentCredentials,
  runnerSignInsLeft,
} from "../src/runner-execution";
import { RUNNER_ACCOUNT, signInRunnerAccount } from "./runner-account-home";

const execution = "01J00000000000000000000003";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function signIn(at: number, id = "one", suffix = "") {
  return JSON.stringify({
    tokens: {
      account_id: id,
      access_token: "fixture-" + at + suffix,
      refresh_token: "fixture-renewal-" + at,
    },
    last_refresh: new Date(at * 1000).toISOString(),
  });
}
function fixture() {
  const root = mkdtempSync("/dev/shm/paws-codex-test-");
  roots.push(root);
  const home = signInRunnerAccount(root, "codex");
  const source = join(home, ".codex/auth.json");
  mkdirSync(join(home, ".codex"), { recursive: true, mode: 0o700 });
  writeFileSync(source, signIn(100), { mode: 0o600 });
  const turn = agentAccountTurn(home, "codex", execution);
  mkdirSync(turn.directory, { mode: 0o700 });
  const target = join(turn.directory, "auth.json");
  return { root, home, source, turn, target };
}
test("a CLI rewrite before a restart is masked, and the turn reads the account's file again", () => {
  const { target, home, source } = fixture();
  writeFileSync(target, signIn(200));
  const recovered = agentAccountTurn(home, "codex", execution, true);
  const seen: string[] = [];
  const mask = (folder: string) =>
    seen.push(readFileSync(join(folder, ".codex/auth.json"), "utf8"));
  recovered.remember(mask);
  recovered.remember(mask);
  expect(seen).toEqual([signIn(200)]);
  expect(readFileSync(target, "utf8")).toBe(readFileSync(source, "utf8"));
});
test("a CLI rewrite stays while the account has no file to follow", () => {
  const { target, source, turn } = fixture();
  writeFileSync(target, signIn(200));
  rmSync(source);
  turn.remember(() => {});
  expect(readFileSync(target, "utf8")).toBe(signIn(200));
});
test("a link to anything but the account's own file is refused", () => {
  const { target, root, turn } = fixture();
  symlinkSync(join(root, "elsewhere"), target);
  expect(() => turn.remember(() => {})).toThrow("Cannot verify");
});
test("recovery refuses public turn directories", () => {
  const { turn, home } = fixture();
  chmodSync(turn.directory, 0o755);
  expect(() => agentAccountTurn(home, "codex", execution, true)).toThrow("Cannot verify");
});
test("only the removed binding's turns are cleaned up", () => {
  const { root, turn, target, source } = fixture();
  writeFileSync(target, signIn(200));
  const other = signInRunnerAccount(root, "codex", {
    ...RUNNER_ACCOUNT,
    bindingId: "01J00000000000000000000004",
  });
  const sibling = agentAccountTurn(other, "codex", execution);
  mkdirSync(sibling.directory, { mode: 0o700 });
  const store = runnerAgentCredentials(root);
  rmSync(source);
  expect(runnerSignInsLeft(root).some((entry) => entry.includes(RUNNER_ACCOUNT.bindingId))).toBe(
    true,
  );
  store.remove(RUNNER_ACCOUNT, "codex");
  expect(existsSync(turn.directory)).toBe(false);
  expect(existsSync(sibling.directory)).toBe(true);
});

test("a Codex turn follows the daemon's newer file after a CLI rewrite", () => {
  const { turn, source, target: file } = fixture();
  writeFileSync(
    source,
    JSON.stringify({
      tokens: {
        refresh_token: "",
        access_token:
          "e30." + Buffer.from(JSON.stringify({ exp: 3600 })).toString("base64url") + ".fixture",
      },
    }),
  );
  try {
    writeFileSync(file, "{}");
    let masked = false;
    turn.remember(() => {
      masked = true;
    });
    expect(masked).toBe(true);
    writeFileSync(
      source,
      JSON.stringify({ tokens: { refresh_token: "", access_token: "lease-two" } }),
    );
    expect(readFileSync(file).equals(readFileSync(source))).toBe(true);
  } finally {
    turn.close();
  }
});

test("an interrupted in-memory Codex overlay prevents VM sleep until recovered", () => {
  const parent = mkdtempSync("/dev/shm/paws-codex-test-");
  roots.push(parent);
  const home = join(parent, ".paws-accounts", "binding");
  mkdirSync(home, { recursive: true });
  const turn = agentAccountTurn(home, "codex", execution);
  expect(runnerSignInsLeft(parent).some((entry) => entry.includes(execution))).toBe(true);
  const recovered = agentAccountTurn(home, "codex", execution, true);
  expect(recovered.directory).toBe(turn.directory);
  recovered.close();
  expect(runnerSignInsLeft(parent)).toEqual([]);
});

test("a resumed worker cannot reopen a turn still held by a helper unit", () => {
  const { home, turn } = fixture();
  writeFileSync(join(dirname(turn.directory), ".helper-unit"), "fixture");
  expect(() => agentAccountTurn(home, "codex", execution, true)).toThrow("Cannot verify");
});
