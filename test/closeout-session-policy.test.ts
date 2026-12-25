import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, expect, test } from "bun:test";
import {
  createCloseoutSession,
  candidatePolicyDigests,
  decodePolicyFiles,
  encodePolicyFiles,
  encodePolicyChunk,
  POLICY_SCHEMA_SUMMARY,
  trustedPolicyFiles,
  workspacePolicyFiles,
  type PolicyDigests,
  type PolicyFilesLoad,
} from "../src/closeout-spec";
import { remoteCloseoutPolicy } from "../src/runner-worker";
import { waitFor } from "./wait-for";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Report = { required: { id: string }[]; pending: string[]; blocked: string | null };

function git(cwd: string, ...args: string[]) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

function policy(id: string): string {
  return [
    'specVersion: "0.1"',
    "items:",
    `  - id: ${id}`,
    "    kind: command",
    "    gate: beforePR",
    '    exec: ["true"]',
    "    timeoutSeconds: 30",
    "",
  ].join("\n");
}

function directory(): string {
  const root = mkdtempSync(join(tmpdir(), "paws-session-policy-"));
  roots.push(root);
  return root;
}

function workspace(policyText: string): string {
  const root = directory();
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Test");
  mkdirSync(join(root, ".agents"), { recursive: true });
  writeFileSync(join(root, ".agents", "closeout.yaml"), policyText);
  writeFileSync(join(root, "README.md"), "seed\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "seed");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(root, "README.md"), "changed\n");
  return root;
}

function trusted(id: string): PolicyFilesLoad {
  const root = directory();
  mkdirSync(join(root, ".agents"), { recursive: true });
  writeFileSync(join(root, ".agents", "closeout.yaml"), policy(id));
  return workspacePolicyFiles(root);
}

async function report(session: ReturnType<typeof createCloseoutSession>): Promise<Report> {
  return JSON.parse(await session.report()) as Report;
}

test("get_closeout uses the trusted policy and ignores the policy in the workspace", async () => {
  const root = workspace(policy("edited-on-branch"));
  const session = createCloseoutSession(root, { policy: async () => trusted("lint") });
  const listed = await report(session);
  expect(listed.required.map((item) => item.id)).toEqual(["lint"]);
  expect(listed.pending).toEqual(["lint"]);
});

test("get_closeout includes the policy schema only when the change edits a policy input", async () => {
  const root = workspace(policy("lint"));
  const session = createCloseoutSession(root, { policy: async () => trusted("lint") });
  const schemaOf = async () =>
    (JSON.parse(await session.report()) as { policy_schema?: string }).policy_schema;
  expect(await schemaOf()).toBeUndefined();
  writeFileSync(join(root, ".agents", "closeout.yaml"), policy("typecheck"));
  expect(await schemaOf()).toBe(POLICY_SCHEMA_SUMMARY);
});

test("get_closeout includes the policy schema when the change adds the first policy", async () => {
  const root = directory();
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Test");
  writeFileSync(join(root, "README.md"), "seed\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "seed");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  const session = createCloseoutSession(root, {
    policy: async () => ({ ok: true, absent: true }),
  });
  const schemaOf = async () =>
    (JSON.parse(await session.report()) as { policy_schema?: string }).policy_schema;
  expect(await schemaOf()).toBeUndefined();
  mkdirSync(join(root, ".agents"), { recursive: true });
  writeFileSync(join(root, ".agents", "closeout.yaml"), policy("lint"));
  expect(await schemaOf()).toBe(POLICY_SCHEMA_SUMMARY);
});

test("a policy change between two get_closeout calls is picked up", async () => {
  const root = workspace(policy("edited-on-branch"));
  const versions = [trusted("lint"), trusted("typecheck")];
  let call = 0;
  const session = createCloseoutSession(root, {
    policy: async () => versions[Math.min(call++, versions.length - 1)]!,
  });
  expect((await report(session)).required.map((item) => item.id)).toEqual(["lint"]);
  expect((await report(session)).required.map((item) => item.id)).toEqual(["typecheck"]);
});

test("a policy Paws cannot provide blocks with its reason", async () => {
  const root = workspace(policy("edited-on-branch"));
  const session = createCloseoutSession(root, {
    policy: async () => ({ ok: false, message: "Paws could not provide the Closeout policy" }),
  });
  expect((await report(session)).blocked).toContain("Paws could not provide the Closeout policy");
  expect(await session.run("edited-on-branch")).toContain(
    "Paws could not provide the Closeout policy",
  );
});

test("policy files that do not match their digest block", async () => {
  const root = workspace(policy("edited-on-branch"));
  const loaded = trusted("lint");
  if (!loaded.ok || loaded.absent) throw new Error("fixture policy is missing");
  const session = createCloseoutSession(root, {
    policy: async () => ({ ...loaded, digest: `sha256:${"0".repeat(64)}` }),
  });
  expect((await report(session)).blocked).toContain("digest");
});

test("the trusted policy comes from origin/main, not from the worktree", async () => {
  const origin = directory();
  git(origin, "init", "-q", "--bare", "-b", "main");
  const seed = workspace(policy("lint"));
  git(seed, "remote", "add", "origin", origin);
  git(seed, "push", "-q", "origin", "HEAD:main");
  const clone = directory();
  git(clone, "clone", "-q", origin, ".");
  writeFileSync(join(clone, ".agents", "closeout.yaml"), policy("edited-on-branch"));
  const first = await trustedPolicyFiles(clone);
  const digests = (await candidatePolicyDigests(clone)) as PolicyDigests | null;
  expect(digests?.paths).toContain(".agents/closeout.yaml");
  expect(digests?.digest).toBe(first.ok && !first.absent ? first.digest : undefined);
  expect(first.ok && !first.absent && first.digest).toBe(
    (trusted("lint") as { digest: string }).digest,
  );
  writeFileSync(join(seed, ".agents", "closeout.yaml"), policy("typecheck"));
  git(seed, "commit", "-q", "-am", "change policy");
  git(seed, "push", "-q", "origin", "HEAD:main");
  const second = await trustedPolicyFiles(clone);
  expect(second.ok && !second.absent && second.digest).toBe(
    (trusted("typecheck") as { digest: string }).digest,
  );
});

test("main's policy that does not load reports its error and the commit that broke it", async () => {
  const origin = directory();
  git(origin, "init", "-q", "--bare", "-b", "main");
  const seed = workspace(policy("lint"));
  git(seed, "remote", "add", "origin", origin);
  writeFileSync(join(seed, ".agents", "closeout.yaml"), "rules:\n  - id: no-probe\n");
  writeFileSync(join(seed, "README.md"), "later\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "break the policy");
  const broke = git(seed, "rev-parse", "HEAD");
  writeFileSync(join(seed, "README.md"), "later still\n");
  git(seed, "commit", "-qam", "unrelated");
  git(seed, "push", "-q", "origin", "HEAD:main");
  const clone = directory();
  git(clone, "clone", "-q", origin, ".");
  expect(await candidatePolicyDigests(clone)).toMatchObject({
    ok: false,
    path: ".agents/closeout.yaml",
    main: git(seed, "rev-parse", "HEAD"),
    commit: broke,
  });
  git(clone, "remote", "set-url", "origin", join(origin, "missing"));
  expect(await candidatePolicyDigests(clone)).toBeNull();
});

test("policy files round trip through the runner answer and bad answers block", () => {
  const loaded = trusted("lint");
  const decoded = decodePolicyFiles(encodePolicyFiles(loaded));
  expect(decoded).toEqual(loaded);
  expect(decodePolicyFiles(encodePolicyFiles({ ok: true, absent: true }))).toEqual({
    ok: true,
    absent: true,
  });
  expect(decodePolicyFiles(encodePolicyFiles({ ok: false, message: "fetch failed" }))).toEqual({
    ok: false,
    message: "fetch failed",
  });
  expect(decodePolicyFiles("not json")).toMatchObject({ ok: false });
});

test("a remote session asks Paws for the policy through the runner channel", async () => {
  const emitted: unknown[] = [];
  const loaded = trusted("lint");
  const load = remoteCloseoutPolicy(
    (event) => emitted.push(event),
    async (requestId) => {
      expect(emitted).toEqual([
        { type: "closeout_policy", requestId, offset: 0, includeRulecheckMode: true },
      ]);
      return { answer: encodePolicyFiles(loaded) };
    },
    new AbortController().signal,
  );
  expect(await load()).toEqual(loaded);
  const failing = remoteCloseoutPolicy(
    () => {},
    async () => {
      throw new Error("channel closed");
    },
    new AbortController().signal,
  );
  expect(await failing()).toMatchObject({
    ok: false,
    message: expect.stringContaining("Paws could not provide the Closeout policy"),
  });
});

test("a remote policy is fetched once for repeated and concurrent calls, and again after five minutes", async () => {
  const loaded = trusted("lint");
  let transfers = 0;
  let clock = 0;
  const load = remoteCloseoutPolicy(
    () => {
      transfers++;
    },
    async () => ({ answer: encodePolicyFiles(loaded) }),
    new AbortController().signal,
    () => clock,
  );
  const [first, second] = await Promise.all([load(), load()]);
  expect(first).toEqual(loaded);
  expect(second).toEqual(loaded);
  clock = 4 * 60_000;
  expect(await load()).toEqual(loaded);
  expect(transfers).toBe(1);
  clock = 5 * 60_000 + 1;
  expect(await load()).toEqual(loaded);
  expect(transfers).toBe(2);
});

test("invalidating the remote policy fetches it again, also when a fetch was already running", async () => {
  const loaded = trusted("lint");
  let transfers = 0;
  let release: (() => void) | undefined;
  const load = remoteCloseoutPolicy(
    () => {
      transfers++;
    },
    async () => {
      if (transfers === 2) await new Promise<void>((resolve) => (release = resolve));
      return { answer: encodePolicyFiles(loaded) };
    },
    new AbortController().signal,
    () => 0,
  );
  expect(await load()).toEqual(loaded);
  load.invalidate();
  const pending = load();
  try {
    await waitFor(() => release);
    load.invalidate();
  } finally {
    release?.();
  }
  expect(await pending).toEqual(loaded);
  expect(await load()).toEqual(loaded);
  expect(transfers).toBe(3);
});

test("a fetch that settles after an invalidation keeps the newer fetch shared", async () => {
  const loaded = trusted("lint");
  const answers: (() => void)[] = [];
  const load = remoteCloseoutPolicy(
    () => {},
    async () => {
      await new Promise<void>((resolve) => answers.push(resolve));
      return { answer: encodePolicyFiles(loaded) };
    },
    new AbortController().signal,
    () => 0,
  );
  const first = load();
  await waitFor(() => answers.length === 1);
  load.invalidate();
  const second = load();
  await waitFor(() => answers.length === 2);
  answers[0]!();
  expect(await first).toEqual(loaded);
  const third = load();
  const fetches = answers.length;
  for (const answer of answers.slice(1)) answer();
  expect(await second).toEqual(loaded);
  expect(await third).toEqual(loaded);
  expect(fetches).toBe(2);
});

test("a failed remote policy fetch is not reused", async () => {
  let attempts = 0;
  const load = remoteCloseoutPolicy(
    () => {},
    async () => {
      attempts++;
      if (attempts === 1) throw new Error("channel closed");
      return { answer: encodePolicyFiles(trusted("lint")) };
    },
    new AbortController().signal,
    () => 0,
  );
  expect(await load()).toMatchObject({ ok: false });
  expect(await load()).toEqual(trusted("lint"));
  expect(attempts).toBe(2);
});

test("large policies are transferred in bounded chunks and policy changes fail closed", async () => {
  const loaded = trusted("lint");
  if (!loaded.ok || loaded.absent) throw new Error("expected policy");
  const large = {
    ...loaded,
    files: new Map([...loaded.files, ["extra", new Uint8Array(100_000).fill(65)]]),
  };
  let request: { offset?: number; hash?: string } = {};
  let count = 0;
  const load = remoteCloseoutPolicy(
    (event) => {
      request = event;
      count++;
    },
    async () => ({ answer: encodePolicyChunk(large, request.offset!, request.hash) }),
    new AbortController().signal,
  );
  expect(await load()).toEqual(large);
  expect(count).toBeGreaterThan(1);
  let changed = false;
  const unstable = remoteCloseoutPolicy(
    (event) => {
      request = event;
    },
    async () => {
      const response = encodePolicyChunk(changed ? loaded : large, request.offset!, request.hash);
      changed = true;
      return { answer: response };
    },
    new AbortController().signal,
  );
  expect(await unstable()).toMatchObject({
    ok: false,
    message: "Closeout policy changed during transfer",
  });
});

test("retry reuse excludes command and setup paths matched by except", async () => {
  const text = [
    'specVersion: "0.1"',
    "setup:",
    "  - id: install",
    '    exec: ["true"]',
    "    timeoutSeconds: 30",
    '    paths: ["**"]',
    '    except: ["ignored/**"]',
    "items:",
    "  - id: unit",
    "    kind: command",
    "    gate: beforePR",
    '    exec: ["true"]',
    "    timeoutSeconds: 30",
    '    paths: ["**"]',
    '    except: ["ignored/**"]',
    "  - id: failed",
    "    kind: command",
    "    gate: beforePR",
    '    exec: ["false"]',
    "    timeoutSeconds: 30",
  ].join("\n");
  const root = workspace(text);
  git(root, "add", ".");
  git(root, "commit", "-qm", "candidate");
  const head = git(root, "rev-parse", "HEAD");
  mkdirSync(join(root, "ignored"));
  writeFileSync(join(root, "ignored", "file.ts"), "changed");
  const loaded = await workspacePolicyFiles(root);
  if (!loaded.ok || loaded.absent) throw new Error("missing policy");
  const session = createCloseoutSession(root, {
    policy: async () => loaded,
    focus: { scope: "changed", head, policyDigest: loaded.digest, passed: ["install", "unit"] },
  });
  const listed = await report(session);
  expect(listed.pending).toEqual(["failed"]);
});

test("a CI fix focus runs a check's since argv with the failed head", async () => {
  const text = [
    'specVersion: "0.1"',
    "items:",
    "  - id: unit",
    "    kind: command",
    "    gate: beforePR",
    '    exec: ["false"]',
    '    since: ["test", "-n", "{since}"]',
    "    timeoutSeconds: 30",
  ].join("\n");
  const root = workspace(text);
  git(root, "add", ".");
  git(root, "commit", "-qm", "candidate");
  const head = git(root, "rev-parse", "HEAD");
  const loaded = await workspacePolicyFiles(root);
  if (!loaded.ok || loaded.absent) throw new Error("missing policy");
  const focus = { scope: "changed" as const, head, policyDigest: loaded.digest, passed: [] };
  const focused = createCloseoutSession(root, {
    policy: async () => loaded,
    focus: { ...focus, since: ["unit"] },
  });
  expect(JSON.parse(await focused.report()).required[0].hint).toBe(`Run test -n ${head}`);
  expect(await focused.run("unit")).toContain("unit passed");
  const other = createCloseoutSession(root, {
    policy: async () => loaded,
    focus: { ...focus, policyDigest: "sha256:other", since: ["unit"] },
  });
  expect(await other.run("unit")).toContain("unit failed");
});
