import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { createCloseoutSession } from "../session";
import type { ResolvedPolicyPresent } from "../types";
import { workspacePolicyFiles } from "../facade";
import {
  createFakeGitReader,
  loadPolicy,
  POLICY_MAX_BYTES,
  PUBLIC_POLICY_PATH,
  type PolicyLoadOutcome,
} from "./index";
import { loadPolicyFiles } from "./load";
import { decodePolicyFiles, encodePolicyFiles } from "./transfer";

const PROBE = ".agents/probes/api-contract.ts";
const PAWS = ".agents/paws.yaml";
const BARE_POLICY = 'specVersion: "0.1"\n';
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("repository probes", () => {
  test("parsing and resolving accept rules with their defaults", async () => {
    const git = createFakeGitReader({
      [PUBLIC_POLICY_PATH]: BARE_POLICY,
      [PAWS]: probes(
        rule("api-contract", PROBE, ['paths: ["src/server/**"]', "failOn: P1", "onFail: approve"]),
        rule("loop-owns-restart", ".agents/probes/loop.ts", [
          "failOn: P0",
          'exec: ["node", "--experimental-strip-types"]',
        ]),
      ),
      [PROBE]: "process.exit(0);\n",
      ".agents/probes/loop.ts": "process.exit(1);\n",
    });
    const loaded = present(await loadPolicy({ repo: tempDir(), git }));
    expect(loaded.rules).toEqual([
      {
        id: "api-contract",
        probe: PROBE,
        probeSha256: sha256("process.exit(0);\n"),
        exec: ["bun"],
        summary: "Summary of api-contract.",
        paths: ["src/server/**"],
        failOn: "P1",
        onFail: "approve",
      },
      {
        id: "loop-owns-restart",
        probe: ".agents/probes/loop.ts",
        probeSha256: sha256("process.exit(1);\n"),
        exec: ["node", "--experimental-strip-types"],
        summary: "Summary of loop-owns-restart.",
        failOn: "P0",
        onFail: "fix",
      },
    ]);
    expect(loaded.items).toEqual([]);
    expect(loaded.files.map((file) => file.path)).toEqual([
      PUBLIC_POLICY_PATH,
      PAWS,
      ".agents/probes/api-contract.ts",
      ".agents/probes/loop.ts",
    ]);
  });

  test("changing a probe's bytes changes the digest", async () => {
    const git = createFakeGitReader({
      [PUBLIC_POLICY_PATH]: BARE_POLICY,
      [PAWS]: probes(rule("api-contract", PROBE, ["failOn: P1"])),
      [PROBE]: "process.exit(0);\n",
    });
    const repo = tempDir();
    const first = present(await loadPolicy({ repo, git }));
    expect(present(await loadPolicy({ repo, git })).digest).toBe(first.digest);
    git.put(PROBE, "process.exit(0); \n");
    expect(present(await loadPolicy({ repo, git })).digest).not.toBe(first.digest);
  });

  test("the worktree copy of a probe is not the digested file", async () => {
    const committed = "committed probe\n";
    const git = createFakeGitReader({
      [PUBLIC_POLICY_PATH]: BARE_POLICY,
      [PAWS]: probes(rule("api-contract", PROBE, ["failOn: P1"])),
      [PROBE]: committed,
    });
    const repo = tempDir();
    const before = present(await loadPolicy({ repo, git }));
    writeFile(repo, PROBE, "process.exit(0); // edited on the branch\n");
    writeFile(
      repo,
      PAWS,
      probes(
        rule("api-contract", PROBE, ["failOn: P3"]),
        rule("branch-rule", PROBE, ["failOn: P1"]),
      ),
    );
    const after = present(await loadPolicy({ repo, git }));
    expect(after.digest).toBe(before.digest);
    expect(after.rules?.map((entry) => entry.id)).toEqual(["api-contract"]);
    expect(after.files.find((file) => file.path === PROBE)?.sha256).toBe(sha256(committed));
  });

  test("a policy without rules keeps the digest it had before rules existed", async () => {
    const bare = 'specVersion: "0.1"\nitems: []\n';
    const loaded = present(
      await loadPolicy({
        repo: tempDir(),
        git: createFakeGitReader({ [PUBLIC_POLICY_PATH]: bare }),
      }),
    );
    expect(loaded.rules).toEqual([]);
    const identity = `{"files":[{"path":"${PUBLIC_POLICY_PATH}","sha256":"${sha256(bare)}"}],"items":[],"specVersion":"0.1"}`;
    expect(loaded.digest).toBe(`sha256:${sha256(identity)}`);
  });

  test("a duplicate id is rejected, against another rule or a check", async () => {
    expectBlocked(
      await origin({
        [PUBLIC_POLICY_PATH]: BARE_POLICY,
        [PAWS]: probes(
          rule("api-contract", PROBE, ["failOn: P1"]),
          rule("api-contract", PROBE, ["failOn: P2"]),
        ),
        [PROBE]: "probe\n",
      }),
      "duplicate requirement id api-contract",
    );
    expectBlocked(
      await origin({
        [PAWS]: pawsProbes("failOn: P1").replace("api-contract", "lint"),
        [PUBLIC_POLICY_PATH]: `${BARE_POLICY}items:\n  - id: lint\n    kind: command\n    gate: beforePR\n    exec: ["true"]\n    timeoutSeconds: 30\n`,
        [PROBE]: "probe\n",
      }),
      "duplicate requirement id lint",
    );
  });

  test("a missing probe is rejected", async () => {
    expectBlocked(
      await origin({
        [PUBLIC_POLICY_PATH]: BARE_POLICY,
        [PAWS]: probes(rule("api-contract", PROBE, ["failOn: P1"])),
      }),
      `probe is missing: ${PROBE}`,
    );
    const root = tempDir();
    writeFile(root, PUBLIC_POLICY_PATH, BARE_POLICY);
    writeFile(root, PAWS, probes(rule("api-contract", PROBE, ["failOn: P1"])));
    mkdirSync(join(root, PROBE), { recursive: true });
    expect(workspacePolicyFiles(root)).toEqual({
      ok: false,
      message: `probe is missing: ${PROBE}`,
      probes: true,
    });
  });

  test("an unknown field is left out; missing fields and bad values are rejected", async () => {
    const unknown = await origin({
      [PUBLIC_POLICY_PATH]: BARE_POLICY,
      [PAWS]: probes(rule("api-contract", PROBE, ["failOn: P1", "timeoutSeconds: 30"])),
      [PROBE]: "probe\n",
    });
    expect(unknown.ok).toBe(true);
    if (unknown.ok)
      expect(unknown.warnings.map((warning) => warning.code)).toEqual(["unknown-policy-keys"]);
    const cases: [string[], string][] = [
      [
        ["failOn: P1", "onFail: ignore"],
        "/probes/0/onFail must be equal to one of the allowed values",
      ],
      [["failOn: P4"], "/probes/0/failOn must be equal to one of the allowed values"],
      [[], "/probes/0 must have required property 'failOn'"],
      [["failOn: P1", "exec: []"], "/probes/0/exec must NOT have fewer than 1 items"],
    ];
    for (const [fields, message] of cases) {
      const result = await origin({
        [PUBLIC_POLICY_PATH]: BARE_POLICY,
        [PAWS]: probes(rule("api-contract", PROBE, fields)),
        [PROBE]: "probe\n",
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toContain(message);
    }
    const multiline = await origin({
      [PUBLIC_POLICY_PATH]: BARE_POLICY,
      [PAWS]: `version: 1\nprobes:\n  - id: api-contract\n    probe: ${PROBE}\n    summary: "two\\nlines"\n    failOn: P1\n`,
      [PROBE]: "probe\n",
    });
    expect(multiline.ok).toBe(false);
    if (!multiline.ok) expect(multiline.message).toContain("/probes/0/summary must match pattern");
  });

  test("an imported policy rejects legacy rules", async () => {
    expectBlocked(
      await origin({
        [PUBLIC_POLICY_PATH]:
          'specVersion: "0.1"\nimports:\n  - path: .agents/shared.yaml\n    as: shared\n',
        ".agents/shared.yaml": BARE_POLICY + "rules: []\n",
        [PROBE]: "probe\n",
      }),
      ".agents/shared.yaml: Move 'rules:' to 'probes:' in .agents/paws.yaml.",
    );
  });

  test("a probe path that escapes the policy root is rejected", async () => {
    for (const probe of ["../outside.ts", "/etc/passwd", "~/probe.ts", ".agents/../../x.ts"]) {
      expectBlocked(
        await origin({
          [PUBLIC_POLICY_PATH]: BARE_POLICY,
          [PAWS]: probes(rule("api-contract", probe, ["failOn: P1"])),
        }),
        `probe path is not repository-relative: ${probe}`,
      );
    }
    const parent = tempDir();
    const root = join(parent, "policy");
    writeFile(parent, "outside.ts", "outside\n");
    writeFile(root, PUBLIC_POLICY_PATH, BARE_POLICY);
    writeFile(root, PAWS, probes(rule("api-contract", "../outside.ts", ["failOn: P1"])));
    expect(workspacePolicyFiles(root)).toEqual({
      ok: false,
      message: "probe path is not repository-relative: ../outside.ts",
      probes: true,
    });
  });

  test("a symlinked probe is rejected in git and on disk", async () => {
    const git = createFakeGitReader({
      [PUBLIC_POLICY_PATH]: BARE_POLICY,
      [PAWS]: probes(rule("api-contract", PROBE, ["failOn: P1"])),
    });
    git.put(PROBE, "../../outside.ts", "120000");
    expectBlocked(await loadPolicy({ repo: tempDir(), git }), `probe is a symlink: ${PROBE}`);

    const parent = tempDir();
    const root = join(parent, "policy");
    writeFile(parent, "outside.ts", "outside\n");
    writeFile(root, PUBLIC_POLICY_PATH, BARE_POLICY);
    writeFile(root, PAWS, probes(rule("api-contract", PROBE, ["failOn: P1"])));
    mkdirSync(join(root, ".agents", "probes"), { recursive: true });
    symlinkSync(join(parent, "outside.ts"), join(root, PROBE));
    expect(workspacePolicyFiles(root)).toEqual({
      ok: false,
      message: `probe is a symlink: ${PROBE}`,
      probes: true,
    });

    const linkedDir = join(parent, "linked");
    writeFile(linkedDir, PUBLIC_POLICY_PATH, BARE_POLICY);
    writeFile(linkedDir, PAWS, probes(rule("api-contract", PROBE, ["failOn: P1"])));
    mkdirSync(join(parent, "elsewhere"));
    writeFile(parent, "elsewhere/api-contract.ts", "outside\n");
    symlinkSync(join(parent, "elsewhere"), join(linkedDir, ".agents", "probes"));
    expect(workspacePolicyFiles(linkedDir)).toEqual({
      ok: false,
      message: `probe is a symlink: ${PROBE}`,
      probes: true,
    });
  });

  test("a probe larger than a policy file may be is rejected", async () => {
    const large = "x".repeat(POLICY_MAX_BYTES + 1);
    expectBlocked(
      await origin({
        [PUBLIC_POLICY_PATH]: BARE_POLICY,
        [PAWS]: probes(rule("api-contract", PROBE, ["failOn: P1"])),
        [PROBE]: large,
      }),
      `probe is larger than ${POLICY_MAX_BYTES} bytes: ${PROBE}`,
    );
    const root = tempDir();
    writeFile(root, PUBLIC_POLICY_PATH, BARE_POLICY);
    writeFile(root, PAWS, probes(rule("api-contract", PROBE, ["failOn: P1"])));
    writeFile(root, PROBE, large);
    expect(workspacePolicyFiles(root)).toEqual({
      ok: false,
      message: `probe is larger than ${POLICY_MAX_BYTES} bytes: ${PROBE}`,
      probes: true,
    });
  });
});

describe("get_closeout lists rules", () => {
  test("only rules whose paths match the change, with their summaries", async () => {
    const policyDir = tempDir();
    writeFile(policyDir, PUBLIC_POLICY_PATH, BARE_POLICY);
    writeFile(
      policyDir,
      PAWS,
      probes(
        rule("api-contract", PROBE, ['paths: ["src/server/**"]', "failOn: P1"]),
        rule("migrations-append-only", ".agents/probes/migrations.ts", [
          'paths: ["src/db/**"]',
          "failOn: P0",
        ]),
        rule("loop-owns-restart", ".agents/probes/loop.ts", ["failOn: P1"]),
      ),
    );
    writeFile(policyDir, PROBE, "probe\n");
    writeFile(policyDir, ".agents/probes/migrations.ts", "probe\n");
    writeFile(policyDir, ".agents/probes/loop.ts", "probe\n");
    const workspace = initRepo();
    const session = createCloseoutSession(workspace, {
      policy: async () => workspacePolicyFiles(policyDir),
    });

    expect(JSON.parse(await session.report())).toEqual({
      required: [],
      pending: [],
      blocked: null,
      bypassed: false,
    });

    writeFile(workspace, "src/server/serve.ts", "export {};\n");
    const report = JSON.parse(await session.report()) as { rules?: unknown; pending: string[] };
    expect(report.rules).toEqual([
      {
        id: "api-contract",
        summary: "Summary of api-contract.",
        matched_paths: ["src/server/serve.ts"],
      },
      {
        id: "loop-owns-restart",
        summary: "Summary of loop-owns-restart.",
        matched_paths: ["src/server/serve.ts"],
      },
    ]);
    expect(report.pending).toEqual([]);
  });
});

describe("probes in repository config", () => {
  test("the runner executes the probe from the confirmed main policy bundle", async () => {
    const workspace = initRepo();
    const git = createFakeGitReader({
      [PUBLIC_POLICY_PATH]: BARE_POLICY,
      [PAWS]: pawsProbes("failOn: P1"),
      [PROBE]: "process.exit(0);\n",
    });
    writeFile(workspace, PAWS, "version: 1\nprobes: []\n");
    writeFile(workspace, PROBE, "process.exit(42);\n");
    const files = await loadPolicyFiles({ repo: workspace, git });
    if (!files.ok || files.absent) throw new Error(JSON.stringify(files));
    expect([...files.files.keys()]).toEqual([PUBLIC_POLICY_PATH, PAWS, PROBE]);
    expect(git.calls.filter((call) => /^(fetch|ls-remote) /.test(call))).toEqual([
      `fetch ${workspace}`,
      `ls-remote ${workspace}`,
    ]);
    expect(git.calls.filter((call) => call.startsWith("ls-tree "))).toEqual(
      [PUBLIC_POLICY_PATH, PAWS, PROBE].map((path) => `ls-tree ${workspace} ${git.commit} ${path}`),
    );
    const bundle = decodePolicyFiles(encodePolicyFiles(files));
    const session = createCloseoutSession(workspace, { policy: async () => bundle });
    const report = JSON.parse(await session.report({ probes: true }));
    expect(report.rules).toEqual([
      expect.objectContaining({
        id: "api-contract",
        result: expect.objectContaining({ exitCode: 0, probeSha256: sha256("process.exit(0);\n") }),
      }),
    ]);
  });

  test("legacy rules are rejected even when probes are configured", async () => {
    const legacy = BARE_POLICY + "rules: []\n";
    const files = { [PUBLIC_POLICY_PATH]: legacy, [PAWS]: pawsProbes("failOn: P1") };
    const message = `${PUBLIC_POLICY_PATH}: Move 'rules:' to 'probes:' in ${PAWS}.`;
    expectBlocked(await origin({ [PUBLIC_POLICY_PATH]: legacy }), message);
    expectBlocked(await origin(files), message);
    const root = tempDir();
    for (const [path, content] of Object.entries(files)) writeFile(root, path, content);
    expect(workspacePolicyFiles(root)).toEqual({ ok: false, message });
  });

  test("the digest tracks probe definitions and scripts across both policy sources", async () => {
    const git = createFakeGitReader({ [PUBLIC_POLICY_PATH]: BARE_POLICY });
    const repo = tempDir();
    const root = tempDir();
    writeFile(root, PUBLIC_POLICY_PATH, BARE_POLICY);
    const load = async (config: string, script: string) => {
      git.put(PAWS, config);
      git.put(PROBE, script);
      writeFile(root, PAWS, config);
      writeFile(root, PROBE, script);
      const trusted = present(await loadPolicy({ repo, git }));
      expect(trusted.files.map(({ path }) => path)).toContain(PAWS);
      expect(workspacePolicyFiles(root)).toMatchObject({ ok: true, digest: trusted.digest });
      return trusted.digest;
    };
    const script = "process.exit(0);\n";
    const original = await load(pawsProbes("failOn: P1"), script);
    expect(await load(`${pawsProbes("failOn: P1")}vm:\n  packages: [bun]\n`, script)).toBe(
      original,
    );
    expect(
      await load(`${pawsProbes("failOn: P1")}closeout: { check_results: notify }\n`, script),
    ).toBe(original);
    expect(await load(pawsProbes("failOn: P2"), script)).not.toBe(original);
    expect(await load(pawsProbes("failOn: P1"), "process.exit(1);\n")).not.toBe(original);
  });

  test("invalid definitions and scripts missing on main are policy errors", async () => {
    expectBlocked(
      await origin({
        [PUBLIC_POLICY_PATH]: BARE_POLICY,
        [PAWS]: "version: 1\ncloseout: { check_results: notify }\nprobes: false\n",
      }),
      "`.agents/paws.yaml` is invalid: /probes must be array",
    );
    expectBlocked(
      await origin({ [PUBLIC_POLICY_PATH]: BARE_POLICY, [PAWS]: "version: 1\npipeline: []\n" }),
      "`.agents/paws.yaml` is invalid: replace pipeline with items in .agents/closeout.yaml, one for each plugin check.",
    );
    expectBlocked(
      await origin({ [PUBLIC_POLICY_PATH]: BARE_POLICY, [PAWS]: pawsProbes("failOn: P4") }),
      `${PAWS}: /probes/0/failOn must be equal to one of the allowed values`,
    );
    const repo = tempDir();
    writeFile(repo, PROBE, "process.exit(0);\n");
    const git = createFakeGitReader({
      [PUBLIC_POLICY_PATH]: BARE_POLICY,
      [PAWS]: pawsProbes("failOn: P1"),
    });
    expectBlocked(await loadPolicy({ repo, git }), `probe is missing: ${PROBE}`);
  });
});

function pawsProbes(...fields: string[]): string {
  return `version: 1\nprobes:\n${rule("api-contract", PROBE, fields)}\n`;
}

function probes(...rules: string[]): string {
  return `version: 1\nprobes:\n${rules.join("\n")}\n`;
}

function rule(id: string, probe: string, fields: string[]): string {
  return [`  - id: ${id}`, `    probe: ${probe}`, `    summary: Summary of ${id}.`]
    .concat(fields.map((field) => `    ${field}`))
    .join("\n");
}

async function origin(files: Record<string, string>): Promise<PolicyLoadOutcome> {
  return await loadPolicy({ repo: tempDir(), git: createFakeGitReader(files) });
}

function present(result: PolicyLoadOutcome): ResolvedPolicyPresent {
  if (!result.ok || result.policy.source === "none") {
    throw new Error(`expected a present policy: ${JSON.stringify(result)}`);
  }
  return result.policy;
}

function expectBlocked(result: PolicyLoadOutcome, message: string): void {
  expect(result).toMatchObject({ ok: false, source: "repo", message });
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "paws-closeout-rules-"));
  temps.push(dir);
  return dir;
}

function writeFile(root: string, path: string, contents: string): void {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, contents);
}

function initRepo(): string {
  const root = tempDir();
  const run = (args: string[]) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  run(["init", "-b", "main"]);
  run(["config", "user.email", "test@example.com"]);
  run(["config", "user.name", "Test"]);
  writeFileSync(join(root, "README.md"), "hello\n");
  run(["add", "README.md"]);
  run(["commit", "-m", "init"]);
  run(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  return root;
}
