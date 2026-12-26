import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  statSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  codexAccountTurn,
  collectRetiredCodexTurns,
  runnerAgentCredentials,
  runnerSignInsLeft,
  shareRunnerAgentState,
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
  const turn = codexAccountTurn(home, execution);
  mkdirSync(turn.directory, { mode: 0o700 });
  const target = join(turn.directory, "auth.json");
  const files = () => [{ path: ".codex/auth.json" as const, data: readFileSync(source, "base64") }];
  return { root, home, source, turn, target, files };
}
test("a late replacement after restart cannot lose an observed renewal", () => {
  const { turn, target, home, files } = fixture();
  writeFileSync(target, signIn(200));
  turn.remember(() => {});
  writeFileSync(target, signIn(150));
  const recovered = codexAccountTurn(home, execution, true);
  const seen: string[] = [];
  recovered.remember((folder) => seen.push(readFileSync(join(folder, ".codex/auth.json"), "utf8")));
  expect(seen.includes(signIn(200))).toBe(true);
  const returned = files();
  recovered.renew(returned);
  expect(returned[0]!.data === Buffer.from(signIn(200)).toString("base64")).toBe(true);
});
test("different credentials with the same timestamp must be reconciled", () => {
  const { turn, target, files } = fixture();
  writeFileSync(target, JSON.stringify(JSON.parse(signIn(100)), null, 2));
  turn.renew(files());
  writeFileSync(target, signIn(100, "one", "-different"));
  expect(() => turn.renew(files())).toThrow("Cannot verify");
});
test("an unexpected or missing source never discards a rotating replacement", () => {
  const { turn, target, source, files } = fixture();
  writeFileSync(target, signIn(200));
  writeFileSync(source, "{}");
  expect(() => turn.renew(files())).toThrow("Cannot verify");
  expect(() => turn.remember(() => {})).toThrow("Cannot verify");
  rmSync(source);
  expect(() => turn.renew([])).toThrow("Cannot verify");
  expect(readFileSync(target, "utf8") === signIn(200)).toBe(true);
});
test("recovery refuses public turn directories", () => {
  const { turn, home } = fixture();
  chmodSync(turn.directory, 0o755);
  expect(() => codexAccountTurn(home, execution, true)).toThrow("Cannot verify");
});
test("only the removed binding's turns are cleaned up after confirmed supersession", () => {
  const { root, turn, target } = fixture();
  writeFileSync(target, signIn(200));
  const other = signInRunnerAccount(root, "codex", {
    ...RUNNER_ACCOUNT,
    bindingId: "01J00000000000000000000004",
  });
  const sibling = codexAccountTurn(other, execution);
  mkdirSync(sibling.directory, { mode: 0o700 });
  const store = runnerAgentCredentials(root);
  store.clearSignIn?.(RUNNER_ACCOUNT, "codex");
  expect(runnerSignInsLeft(root).some((entry) => entry.includes(RUNNER_ACCOUNT.bindingId))).toBe(
    true,
  );
  store.remove(RUNNER_ACCOUNT, "codex");
  expect(existsSync(turn.directory)).toBe(false);
  expect(existsSync(sibling.directory)).toBe(true);
});

test("a later agent only consumes the runner's retirement for that exact directory", () => {
  const { turn, root, home } = fixture();
  const folder = dirname(turn.directory);
  const name = basename(folder) + "." + statSync(folder).ino;
  const marker = join(home, name + ".retired");
  const uid = process.getuid!();
  writeFileSync(marker, "wrong", { mode: 0o640 });
  chmodSync(marker, 0o640);
  collectRetiredCodexTurns(root, uid);
  expect(existsSync(folder)).toBe(true);
  writeFileSync(marker, name);
  shareRunnerAgentState(home, { runnerUid: uid, agentGid: process.getgid!() });
  collectRetiredCodexTurns(root, uid + 1);
  expect(existsSync(folder)).toBe(true);
  collectRetiredCodexTurns(root, uid);
  expect(existsSync(folder)).toBe(false);
  expect(existsSync(marker)).toBe(false);
});

test("a stopped writer cannot strand a retirement request on the VM", () => {
  const { home, turn, root } = fixture();
  const staged = join(
    home,
    basename(dirname(turn.directory)) +
      ".12.retired.2147483646-00000000-0000-4000-8000-000000000001.tmp",
  );
  writeFileSync(staged, "");
  runnerSignInsLeft(root);
  expect(existsSync(staged)).toBe(false);
  expect(existsSync(turn.directory)).toBe(true);
});
test("a malformed lease cannot replace an observed sign-in", () => {
  const { source, target, turn } = fixture();
  writeFileSync(source, JSON.stringify({ tokens: { access_token: {}, refresh_token: "" } }));
  writeFileSync(target, signIn(200));
  expect(() => turn.remember(() => {})).toThrow();
  expect(readFileSync(target, "utf8") === signIn(200)).toBe(true);
});

test("a leased Codex turn follows the daemon's newer file after a CLI rewrite", () => {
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
  const turn = codexAccountTurn(home, execution);
  expect(runnerSignInsLeft(parent).some((entry) => entry.includes(execution))).toBe(true);
  const recovered = codexAccountTurn(home, execution, true);
  expect(recovered.directory).toBe(turn.directory);
  recovered.close();
  expect(runnerSignInsLeft(parent)).toEqual([]);
});

test("a resumed worker cannot reopen a turn still held by a helper unit", () => {
  const { home, turn } = fixture();
  writeFileSync(join(dirname(turn.directory), ".helper-unit"), "fixture");
  expect(() => codexAccountTurn(home, execution, true)).toThrow("Cannot verify");
});
