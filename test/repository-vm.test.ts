import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFakeRepositoryConfigReader,
  parseRepositoryConfig,
  readMirrorRepositoryConfig,
  readRepositoryConfig,
  resolveRepositorySettings,
} from "../src/repository-config";
import { useGitReader } from "../src/closeout-spec";
import { createFakeGitReader } from "../src/closeout-spec/policy";

const FIXTURES = new URL("./fixtures/repository-vm/", import.meta.url).pathname;
const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8");

test("Rulecheck defaults to shadow with a missing or invalid file", () => {
  const invalid = parseRepositoryConfig("version: 1\nrulecheck: { mode: off }\n");
  expect(resolveRepositorySettings(invalid).ruleMode).toEqual({
    value: "shadow",
    source: "default",
  });
  expect(resolveRepositorySettings(undefined).ruleMode).toEqual({
    value: "shadow",
    source: "default",
  });
});

test.each([
  ["rulecheck: { mode: enforce }", "enforce"],
  ["rulecheck: { mode: shadow }", "shadow"],
] as const)("resolves Rulecheck mode for %s", (fields, mode) => {
  const config = parseRepositoryConfig(`version: 1\n${fields}\n`);
  expect(resolveRepositorySettings(config).ruleMode).toEqual({
    value: mode,
    source: "paws.yaml",
  });
});

describe("parseRepositoryConfig", () => {
  test.each(["all", "checks"] as const)("rejects legacy rules in %s scope", (scope) => {
    const config = parseRepositoryConfig("version: 1\nrules: { mode: enforce }\n", scope);
    expect(config.error).toContain("rulecheck.mode");
  });

  test.each(["all", "checks"] as const)("reads setup in order in %s scope", (scope) => {
    const read = (setup: string) => parseRepositoryConfig(`version: 1\nsetup:\n${setup}`, scope);
    const items = `  - { id: install, run: bun install && bun run build }
  - { id: gen, run: make gen, timeout: 60m, paths: ["src/**"], except: ["src/docs/**"] }\n`;
    expect(read(items)).toMatchObject({
      setup: [
        { id: "install", run: "bun install && bun run build", timeoutSeconds: 600 },
        { id: "gen", run: "make gen", timeoutSeconds: 3600, paths: ["src/**"] },
      ],
    });
    for (const [item, field] of [
      ["{ id: Bad_Id, run: make }", "/setup/0/id must match pattern"],
      ["{ id: a, run: make }\n  - { id: a, run: make }", "duplicate id a at /setup/1/id"],
      ["{ id: a, run: make, timeout: 3601s }", "more than 60m at /setup/0/timeout"],
      ["{ id: a, run: make, timeout: 0m }", "/setup/0/timeout must match pattern"],
      ['{ id: a, run: "make\\nmake" }', "/setup/0/run must match pattern"],
      ["{ id: a, run: make, except: [b] }", "/setup/0 must have property paths"],
    ])
      expect(read(`  - ${item}\n`).error).toContain(field!);
  });

  test.each(["all", "checks"] as const)("rejects a pipeline in %s scope", (scope) => {
    for (const list of ["[]", "[{ use: verify-widgets }]"])
      expect(parseRepositoryConfig(`version: 1\npipeline: ${list}\n`, scope).error).toBe(
        "`.agents/paws.yaml` is invalid: replace pipeline with items in .agents/closeout.yaml, one for each plugin check.",
      );
  });

  test("rejects an invalid rulecheck.mode", () => {
    const config = parseRepositoryConfig("version: 1\nrulecheck: { mode: off }\n");
    expect(config.error).toContain("/rulecheck/mode");
  });

  test("preserves probe fields and order at the array limit", () => {
    const probes = Array.from({ length: 64 }, (_, index) => ({
      futureField: { index, values: ["x", false, null] },
    }));
    const config = parseRepositoryConfig(`version: 1\nprobes: ${JSON.stringify(probes)}\n`);
    expect(config.probes).toEqual(probes);
  });

  test.each([
    ["{}", "/probes must be array"],
    ["[[]]", "/probes/0 must be object"],
    [`[${Array(65).fill("{}").join(", ")}]`, "/probes must NOT have more than 64 items"],
  ])("rejects invalid probes %s", (probes, error) => {
    const config = parseRepositoryConfig(`version: 1\nprobes: ${probes}\n`);
    expect(config.error).toContain(`\`.agents/paws.yaml\` is invalid: ${error}`);
  });

  test("reads retry and stop-hook limits and leaves omitted limits to their defaults", () => {
    const limits = {
      ci_fix_attempts: 1,
      ci_reruns: 2,
      closeout_quiet_minutes: 30,
      turn_recoveries: 5,
      stop_hook_refusals: 1,
      closeout_unavailable: 10,
      item_spend_usd: 60,
      item_turns: 15,
    };
    expect(parseRepositoryConfig(`version: 1\nlimits: ${JSON.stringify(limits)}`).limits).toEqual(
      limits,
    );
    expect(parseRepositoryConfig("version: 1").limits).toBeUndefined();
  });

  test.each([0, 12.5, 10000])("reads item_spend_usd %p", (spend) => {
    expect(
      parseRepositoryConfig(`version: 1\nlimits: { item_spend_usd: ${spend} }`).limits,
    ).toEqual({ item_spend_usd: spend });
    expect(
      parseRepositoryConfig("version: 1\nlimits: { ci_reruns: 1 }").limits?.item_spend_usd,
    ).toBeUndefined();
  });

  test.each([
    "ci_fix_attempts: 0",
    "ci_fix_attempts: 11",
    "ci_reruns: -1",
    "ci_reruns: 4",
    "closeout_stall_retries: 1",
    "closeout_quiet_minutes: 10",
    "closeout_quiet_minutes: 721",
    "closeout_quiet_minutes: 20.5",
    "turn_recoveries: -1",
    "turn_recoveries: 6",
    "turn_recoveries: 1.5",
    "stop_hook_refusals: 0",
    "stop_hook_refusals: 11",
    "stop_hook_refusals: 1.5",
    "closeout_unavailable: 0",
    "closeout_unavailable: 11",
    "closeout_unavailable: 1.5",
    "item_spend_usd: -1",
    "item_spend_usd: 10001",
    'item_spend_usd: "60"',
    "item_spend_usd: .nan",
    "item_turns: -1",
    "item_turns: 1001",
    "item_turns: 1.5",
    "unknown: 1",
  ])("rejects invalid limits entry %s", (entry) => {
    expect(parseRepositoryConfig(`version: 1\nlimits: { ${entry} }`).error).toContain("/limits");
  });

  test("trims repository descriptions and enforces the 2,000-character limit", () => {
    const text = "a".repeat(2000);
    expect(parseRepositoryConfig(`version: 1\ndescription: " ${text} "`).description).toBe(text);
    const invalid = parseRepositoryConfig(`version: 1\ndescription: "${text}a"`);
    expect(invalid.error).toContain("/description");
  });

  test.each(["runner", "ci"])("rejects obsolete closeout.test %s", (mode) => {
    expect(parseRepositoryConfig(`version: 1\ncloseout: {test: ${mode}}`).error).toContain(
      "run_in: ci",
    );
  });

  test.each(["poll", "notify"] as const)("accepts closeout.check_results %s", (mode) => {
    const config = parseRepositoryConfig(`version: 1\ncloseout: { check_results: ${mode} }\n`);
    expect(config.error).toBeUndefined();
    expect(config.closeout).toEqual({ check_results: mode });
  });

  test("invalid closeout.check_results reports the schema error", () => {
    const config = parseRepositoryConfig("version: 1\ncloseout: { check_results: push }\n");
    expect(config.error).toContain("`.agents/paws.yaml` is invalid: /closeout/check_results");
  });

  test("reads VM caps and pins including fractional values", () => {
    expect(
      parseRepositoryConfig(
        "version: 1\nvm:\n  max: { cpus: 64, memory_gb: 256 }\n  pinned: { cpus: 0.5 }",
      ),
    ).toEqual({ vm: { max: { cpus: 64, memory_gb: 256 }, pinned: { cpus: 0.5 }, packages: [] } });
  });

  test.each([
    ["max: { cpus: 65 }", "/vm/max/cpus must be <= 64"],
    ["pinned: { memory_gb: 0 }", "/vm/pinned/memory_gb must be > 0"],
    ["max: { cpus: 2 }\n  pinned: { cpus: 4 }", "/vm/pinned/cpus must not exceed /vm/max/cpus"],
    [
      "max: { memory_gb: 8 }\n  pinned: { memory_gb: 16 }",
      "/vm/pinned/memory_gb must not exceed /vm/max/memory_gb",
    ],
  ])("rejects VM settings %s", (vm, reason) => {
    expect(parseRepositoryConfig(`version: 1\nvm:\n  ${vm}`).error).toContain(reason);
  });

  test("a valid file gives its resources and packages", () => {
    expect(parseRepositoryConfig(fixture("valid.yaml"))).toEqual({
      vm: {
        resources: { cpus: 8, memory_gb: 16, disk_gb: 40 },
        packages: ["libc6-dev", "binutils", "libstdc++-15-dev", "libxml2"],
      },
    });
    expect(parseRepositoryConfig(fixture("packages-only.yaml"))).toEqual({
      vm: { packages: ["libc6-dev"] },
    });
    expect(parseRepositoryConfig("version: 1\n")).toEqual({ vm: { packages: [] } });
    expect(parseRepositoryConfig("version: 1\nvm:\n  resources: { cpus: 0.5 }\n")).toEqual({
      vm: { resources: { cpus: 0.5 }, packages: [] },
    });
  });

  test("vm.providers keeps the order of the file", () => {
    expect(
      parseRepositoryConfig("version: 1\nvm:\n  providers: [boat, host, other-cloud]\n"),
    ).toEqual({ vm: { providers: ["boat", "host", "other-cloud"], packages: [] } });
  });

  test.each([
    ["[]", "/vm/providers must NOT have fewer than 1 items"],
    ["[boat, host, boat]", "/vm/providers must NOT have duplicate items"],
    ["[Boat]", "/vm/providers/0 must match pattern"],
    ["boat", "/vm/providers must be array"],
  ])("vm.providers %s makes the file invalid", (providers, reason) => {
    expect(parseRepositoryConfig(`version: 1\nvm:\n  providers: ${providers}\n`)).toEqual({
      vm: { packages: [] },
      error: expect.stringContaining(reason),
      setting: "providers",
    });
  });

  test.each([
    "unknown: {}",
    "reviewer: { model: opus }",
    "reviewer: { agent: claude, effort: 'very high' }",
  ])("rejects an invalid agents entry %s", (entry) => {
    expect(parseRepositoryConfig(`version: 1\nagents:\n  ${entry}\n`).error).toBeDefined();
  });

  test.each([
    ["allowed", "allowed: [claude]"],
    ["models", "models: [opus]"],
    ["max_effort", "max_effort: high"],
  ])("rejects the removed agents key %s by name", (key, entry) => {
    expect(
      parseRepositoryConfig(
        `version: 1\nagents:\n  implementer: { agent: claude, model: opus, effort: high }\n  ${entry}\n`,
      ).error,
    ).toBe(`\`.agents/paws.yaml\` is invalid: /agents has unknown key "${key}"`);
  });

  test.each([
    [
      "bad-package.yaml",
      '/vm/packages/1 must match pattern "^[a-z0-9][a-z0-9+.-]{0,99}$"',
      "packages",
    ],
    ["too-many-cpus.yaml", "/vm/resources/cpus must be <= 64", "cpus"],
    ["zero-memory.yaml", "/vm/resources/memory_gb must be > 0", "memory_gb"],
    ["too-much-disk.yaml", "/vm/resources/disk_gb must be <= 1000", "disk_gb"],
    ["unknown-key.yaml", '/vm/resources has unknown key "gpus"', "gpus"],
    ["wrong-version.yaml", "/version must be 1", "version"],
  ])("%s is reported and falls back to the defaults", (name, reason, setting) => {
    expect(parseRepositoryConfig(fixture(name))).toEqual({
      vm: { packages: [] },
      error: `\`.agents/paws.yaml\` is invalid: ${reason}`,
      setting,
    });
  });

  test("bad YAML, a top-level unknown key and too many packages are reported", () => {
    expect(parseRepositoryConfig("version: 1\nvm:\n  resources: { cpus: 4\n").error).toStartWith(
      "`.agents/paws.yaml` is invalid: invalid YAML: ",
    );
    expect(parseRepositoryConfig("version: 1\nimage: ubuntu\n")).toEqual({
      vm: { packages: [] },
      error: '`.agents/paws.yaml` is invalid: the file has unknown key "image"',
      setting: "image",
    });
    expect(parseRepositoryConfig('version: 1\nvm:\n  packages: ["curl\\n"]\n').error).toBe(
      '`.agents/paws.yaml` is invalid: /vm/packages/0 must match pattern "^[a-z0-9][a-z0-9+.-]{0,99}$"',
    );
    expect(parseRepositoryConfig('version: "1"\n').error).toBe(
      "`.agents/paws.yaml` is invalid: /version must be 1",
    );
    expect(parseRepositoryConfig("vm: {}\n").error).toContain("required property 'version'");
    const many = Array.from({ length: 101 }, (_, index) => `p${index}`);
    expect(parseRepositoryConfig(`version: 1\nvm:\n  packages: [${many.join(", ")}]\n`).error).toBe(
      "`.agents/paws.yaml` is invalid: /vm/packages must NOT have more than 100 items",
    );
  });
});

describe("readRepositoryConfig", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function git(cwd: string, ...args: string[]): string {
    const result = Bun.spawnSync(
      ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      { cwd, stdout: "pipe", stderr: "pipe" },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }

  function repository(): string {
    const dir = mkdtempSync(join(tmpdir(), "repository-vm-"));
    dirs.push(dir);
    git(dir, "init", "-q", "-b", "main");
    mkdirSync(join(dir, ".agents"));
    return dir;
  }

  test("reads the file from trusted main, never from the candidate", async () => {
    const repo = repository();
    writeFileSync(join(repo, ".agents/paws.yaml"), fixture("valid.yaml"));
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "main");
    git(repo, "update-ref", "refs/paws/upstream-main", "HEAD");
    writeFileSync(
      join(repo, ".agents/paws.yaml"),
      "version: 1\nvm:\n  resources: { cpus: 64 }\n  packages: [evil]\n",
    );
    git(repo, "commit", "-qam", "candidate");
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    writeFileSync(join(repo, ".agents/paws.yaml"), "not: [valid");

    expect(await readRepositoryConfig(repo)).toEqual(parseRepositoryConfig(fixture("valid.yaml")));
  });

  test("a missing file is marked with its main-branch error", async () => {
    const repo = repository();
    git(repo, "commit", "-q", "--allow-empty", "-m", "main");
    git(repo, "update-ref", "refs/paws/upstream-main", "HEAD");
    expect(await readRepositoryConfig(repo)).toEqual({
      vm: { packages: [] },
      missing: true,
      error: "`.agents/paws.yaml` is missing on main",
    });
  });

  test("the previous VM file path is ignored", async () => {
    const repo = repository();
    writeFileSync(join(repo, ".agents/vm.yaml"), 'specVersion: "1"\npackages: [old]\n');
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "main");
    git(repo, "update-ref", "refs/paws/upstream-main", "HEAD");
    expect(await readRepositoryConfig(repo)).toEqual({
      vm: { packages: [] },
      missing: true,
      error: "`.agents/paws.yaml` is missing on main",
    });
  });

  test("reads a controller mirror's file from origin's current main", async () => {
    const upstream = repository();
    writeFileSync(join(upstream, ".agents/paws.yaml"), "version: 1\nvm:\n  packages: [old]\n");
    git(upstream, "add", ".");
    git(upstream, "commit", "-qm", "main");
    const mirror = join(upstream, "mirror.git");
    git(upstream, "clone", "-q", "--bare", upstream, mirror);
    writeFileSync(join(upstream, ".agents/paws.yaml"), fixture("valid.yaml"));
    git(upstream, "commit", "-qam", "later");
    expect(await readMirrorRepositoryConfig(mirror)).toEqual({
      ...parseRepositoryConfig(fixture("valid.yaml")),
      mainCommit: git(upstream, "rev-parse", "HEAD"),
    });
    expect((await readMirrorRepositoryConfig(join(upstream, "missing"))).error).toContain(
      "is not cloned",
    );
  });

  test("a given remote reader reads origin main even when a local mirror is present", async () => {
    const upstream = repository();
    writeFileSync(join(upstream, ".agents/paws.yaml"), "version: 1\nvm:\n  packages: [local]\n");
    git(upstream, "add", ".");
    git(upstream, "commit", "-qm", "main");
    const mirror = join(upstream, "mirror.git");
    git(upstream, "clone", "-q", "--bare", upstream, mirror);
    const remote = createFakeGitReader({ ".agents/paws.yaml": fixture("valid.yaml") });
    const fallback = createFakeGitReader({ ".agents/paws.yaml": "version: 1\n" });
    useGitReader(fallback);
    try {
      expect(await readMirrorRepositoryConfig(mirror, remote)).toEqual({
        ...parseRepositoryConfig(fixture("valid.yaml")),
        mainCommit: remote.commit,
      });
    } finally {
      useGitReader(null);
    }
    expect(remote.calls.slice(0, 2)).toEqual([`fetch ${mirror}`, `ls-remote ${mirror}`]);
    expect(fallback.calls).toEqual([]);
  });

  test("a missing mirror is read from GitHub, and mirrors off read main fresh", async () => {
    const missing = join(repository(), "missing");
    const remote = createFakeGitReader({ ".agents/paws.yaml": fixture("valid.yaml") });
    remote.listError = "not read from GitHub yet";
    remote.fill = async () => {
      const cold = remote.listError !== undefined;
      remote.listError = undefined;
      return cold;
    };
    expect(await readMirrorRepositoryConfig(missing, remote)).toEqual({
      ...parseRepositoryConfig(fixture("valid.yaml")),
      mainCommit: remote.commit,
    });
    expect(remote.calls.slice(0, 2)).toEqual([`fetch ${missing}`, `ls-remote ${missing}`]);

    useGitReader(remote);
    try {
      remote.mainCommit = () => "a".repeat(40);
      remote.commit = "b".repeat(40);
      remote.put(".agents/paws.yaml", "version: 1\nvm:\n  packages: [git]\n");
      expect(await readMirrorRepositoryConfig(missing)).toEqual({
        vm: { packages: ["git"] },
        mainCommit: remote.commit,
      });
      expect(remote.calls).toContain(`ls-tree ${missing} ${"b".repeat(40)} .agents/paws.yaml`);
    } finally {
      useGitReader(null);
    }
  });

  test("a repository without trusted main is reported", async () => {
    const repo = repository();
    expect(await readRepositoryConfig(repo)).toEqual({
      vm: { packages: [] },
      kind: "unavailable",
      mainRefused: true,
      error: `\`.agents/paws.yaml\` could not be read: ${repo} has no refs/paws/upstream-main`,
    });
  });
});

test("the fake parses the text it holds and records each read", async () => {
  const fake = createFakeRepositoryConfigReader({ "acme/app": fixture("valid.yaml") });
  expect((await fake.read("acme/app")).vm.resources).toEqual({
    cpus: 8,
    memory_gb: 16,
    disk_gb: 40,
  });
  expect(await fake.read("acme/other")).toEqual({ vm: { packages: [] } });
  expect(fake.calls).toEqual(["acme/app", "acme/other"]);
});
