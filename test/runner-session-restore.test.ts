import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { git } from "../src/acp";
import type { FakeResult, FakeScript } from "../src/acp/testing/script";
import { initializeRunnerAuthority } from "../src/runner-identity";
import { prepareOpenCodeExecution } from "../src/runner-worker/opencode-execution";
import type { RunnerJob } from "../src/runner-execution";
import { executeRunnerCommand, type RunnerWorkerOptions } from "../src/runner-worker";
import { RunnerCommandSchema, withoutJournalTime } from "../src/runner-protocol";
import { launchOf, packaged } from "./agent-package";
import { RUNNER_ACCOUNT, signInRunnerAccount } from "./runner-account-home";

const linux = process.platform === "linux" && process.getuid!() !== 0;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const EXECUTION = "01J00000000000000000000002";
const SESSION = "4f1c2a3b-claude-session";
const RUN = "01J0000000000000000000RUN2";

type Entry = { path: string; data: string };

function bundleOf(entries: Entry[]): Buffer {
  return gzipSync(
    entries
      .map(
        (entry) =>
          `{"path":${JSON.stringify(entry.path)},"mode":420,"data":"${Buffer.from(entry.data).toString("base64")}"}\n`,
      )
      .join(""),
  );
}

function opencodePackage(options: { sessionVersions?: string[] }) {
  const target = packaged("opencode", ["acp"]);
  const { sessionVersions } = options;
  return launchOf({ ...target, program: { ...target.program, sessionVersions } });
}

/* Why: One program does everything in a package, so the scripted agent and the commands share a file. */
function agentCommand(root: string) {
  return `acp) exec ${process.execPath} ${fakeAgent} ${root}/trace.json ${root}/script.json;;`;
}

async function fixture(
  agent: "claude" | "opencode" = "claude",
  sessionId = SESSION,
  vmHome?: string,
) {
  const root = mkdtempSync(join(tmpdir(), "paws-session-restore-"));
  roots.push(root);
  const source = join(root, "source");
  const agentHome = vmHome ?? join(root, "home");
  const workRoot = join(root, "work");
  const output = join(root, "output", EXECUTION);
  for (const path of [source, agentHome, output]) mkdirSync(path, { recursive: true });
  const home = signInRunnerAccount(agentHome, agent);
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  await git(["init", "-b", "main", source]);
  writeFileSync(join(source, "original.txt"), "original");
  await git(["-C", source, "add", "."]);
  await git(["-C", source, "commit", "-m", "initial"], { env });
  const baseSha = (await git(["-C", source, "rev-parse", "HEAD"])).trim();
  const repositoryBundle = join(root, "source.bundle");
  await git(["-C", source, "bundle", "create", repositoryBundle, "--all"]);
  chmodSync(repositoryBundle, 0o600);
  const checkout = join(workRoot, RUN);
  const projectName = checkout.replace(/[^a-zA-Z0-9]/g, "-");
  const base = `.claude/projects/${projectName}`;
  const project = join(home, base);
  const sessionFile = join(project, `${SESSION}.jsonl`);
  const saved: Entry[] = [
    { path: `${base}/${SESSION}.jsonl`, data: '{"type":"user","turn":4}\n' },
    { path: `${base}/${SESSION}/subagents/agent-1.jsonl`, data: '{"type":"assistant"}\n' },
  ];
  const sessionBundle = join(root, "session.ndjson.gz");
  function command(bundle: Buffer, restore = true): RunnerJob["command"] {
    return {
      id: "cmd",
      type: "run",
      runnerId: "runner-b",
      workspaceId: "workspace",
      runId: RUN,
      itemId: "item",
      generation: 5,
      issuedAt: 1,
      expiresAt: Date.now() + 60_000,
      profile: { agent, model: "fixture-model" },
      account: RUNNER_ACCOUNT,
      repository: { id: "acme/repo", baseSha },
      prompt: "Implement the request",
      checkpoint: false,
      ...(restore
        ? {
            resumeSessionId: sessionId,
            restoreSession: {
              generation: 4,
              agent,
              agentVersion: agent === "opencode" ? "2.6.3" : "2.1.7",
              sessionId,
              sha256: createHash("sha256").update(bundle).digest("hex"),
              sizeBytes: bundle.length,
            },
          }
        : {}),
    };
  }
  async function execute(options: {
    bundle: Buffer;
    stored?: Buffer | null;
    restore?: boolean;
    script?: Partial<FakeScript>;
    certificate?: string;
    fromPackage?: { program: string; sessionVersions?: string[] };
    plugin?: Pick<
      RunnerWorkerOptions,
      | "openCodeExecution"
      | "sessionSupport"
      | "sessionProgram"
      | "sessionCommandMs"
      | "sessionSnapshotMaxBytes"
    >;
  }) {
    writeFileSync(
      join(root, "script.json"),
      JSON.stringify({
        model: "fixture-model",
        sessionId: "new-session",
        loadSession: true,
        loadFile: sessionFile,
        steps: [{ type: "end" }],
        ...options.script,
      }),
    );
    const stored = options.stored === undefined ? options.bundle : options.stored;
    if (stored) writeFileSync(sessionBundle, stored);
    const result = await executeRunnerCommand({
      ...options.plugin,
      job: {
        executionId: EXECUTION,
        ...(options.certificate ? { credentials: { certificate: options.certificate } } : {}),
        command: {
          ...command(options.bundle, options.restore ?? true),
          ...(options.fromPackage ? { provider: opencodePackage(options.fromPackage) } : {}),
        },
      },
      repositoryBundle,
      ...(stored ? { sessionBundle } : {}),
      outputDirectory: output,
      workRoot,
      home: agentHome,
      resultsGid: process.getgid!(),
      launch: options.fromPackage
        ? { command: options.fromPackage.program, args: ["acp"] }
        : {
            command: process.execPath,
            args: [fakeAgent, join(root, "trace.json"), join(root, "script.json")],
          },
    });
    const trace = JSON.parse(readFileSync(join(root, "trace.json"), "utf8")) as FakeResult;
    const events = readFileSync(join(output, "events.jsonl"), "utf8")
      .trimEnd()
      .split("\n")
      .map(
        (line) =>
          withoutJournalTime(JSON.parse(line)) as {
            type: string;
            restored?: boolean;
            notice?: boolean;
            text?: string;
            reason?: string;
          },
      );
    return {
      result,
      trace,
      events,
      restores: events.filter((event) => event.type === "session_restore"),
    };
  }
  function restoredFiles(): string[] {
    const found: string[] = [];
    const walk = (directory: string, relative: string) => {
      if (!existsSync(directory)) return;
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (entry.isDirectory()) walk(join(directory, entry.name), `${relative}/${entry.name}`);
        else found.push(`${relative}/${entry.name}`);
      }
    };
    walk(join(home, ".claude", "projects"), ".claude/projects");
    return found.sort();
  }
  const restoring = (provider: object) => ({ ...command(Buffer.from("saved")), provider });
  return {
    root,
    home,
    base,
    project,
    sessionFile,
    saved,
    execute,
    restoredFiles,
    output,
    restoring,
  };
}

test.skipIf(!linux)(
  "a moved run writes the saved session at the same path, loads it and says so",
  async () => {
    const { base, sessionFile, saved, execute, restoredFiles } = await fixture();
    const { result, trace, restores } = await execute({ bundle: bundleOf(saved) });
    expect(result.run.stopReason).toBe("end_turn");
    expect(trace.methods).toContain("session/load");
    expect(trace.methods).not.toContain("session/new");
    expect((trace.loaded as { sessionId: string }).sessionId).toBe(SESSION);
    expect(trace.loadedFile).toBe('{"type":"user","turn":4}\n');
    expect(restoredFiles()).toEqual([
      `${base}/${SESSION}.jsonl`,
      `${base}/${SESSION}/subagents/agent-1.jsonl`,
    ]);
    expect(statSync(sessionFile).mode & 0o777).toBe(0o600);
    expect(String(trace.prompts?.[0] && JSON.stringify(trace.prompts[0]))).toContain(
      "This continues your earlier session",
    );
    expect(restores).toEqual([{ type: "session_restore", restored: true }]);
  },
);

test.skipIf(!linux)(
  "a bundle that does not match its checksum starts a new session and writes nothing",
  async () => {
    const { saved, execute, restoredFiles } = await fixture();
    const bundle = bundleOf(saved);
    const corrupt = Buffer.from(bundle);
    corrupt[corrupt.length - 5]! ^= 0xff;
    const { trace, restores } = await execute({ bundle, stored: corrupt });
    expect(trace.methods).toContain("session/new");
    expect(trace.methods).not.toContain("session/load");
    expect(restoredFiles()).toEqual([]);
    expect(restores).toEqual([{ type: "session_restore", restored: false, reason: "integrity" }]);
  },
);

test.skipIf(!linux)("a session/load error drops the restored files and starts anew", async () => {
  const { saved, execute, restoredFiles } = await fixture();
  const { result, trace, restores } = await execute({
    bundle: bundleOf(saved),
    script: { loadError: "Session format is not supported" },
  });
  expect(result.run.stopReason).toBe("end_turn");
  expect(trace.methods.indexOf("session/load")).toBeLessThan(trace.methods.indexOf("session/new"));
  expect(restoredFiles()).toEqual([]);
  expect(restores).toEqual([{ type: "session_restore", restored: false, reason: "load" }]);
});

test.skipIf(!linux)("a snapshot the runner could not download starts a new session", async () => {
  const { saved, execute, restoredFiles } = await fixture();
  const { trace, restores } = await execute({ bundle: bundleOf(saved), stored: null });
  expect(trace.methods).toContain("session/new");
  expect(trace.methods).not.toContain("session/load");
  expect(restoredFiles()).toEqual([]);
  expect(restores).toEqual([{ type: "session_restore", restored: false, reason: "download" }]);
});

test.skipIf(!linux)(
  "paths outside the session folder are refused and nothing is left behind",
  async () => {
    const { root, home, base, saved, execute, restoredFiles } = await fixture();
    for (const path of [
      `${base}/${SESSION}/../../../../escaped.txt`,
      "../escaped.txt",
      `/${root}/escaped.txt`,
      `.claude/.credentials.json`,
      `.claude/projects/other-project/${SESSION}.jsonl`,
      `${base}/${SESSION}/.credentials.json`,
      `${base}/other-session.jsonl`,
    ]) {
      const { trace, restores } = await execute({
        bundle: bundleOf([...saved, { path, data: "escaped" }]),
      });
      expect(trace.methods).not.toContain("session/load");
      expect(restores).toEqual([{ type: "session_restore", restored: false, reason: "unpack" }]);
      expect(restoredFiles()).toEqual([]);
      expect(existsSync(join(root, "escaped.txt"))).toBe(false);
      expect(existsSync(join(home, "escaped.txt"))).toBe(false);
      expect(existsSync(join(home, ".claude", ".credentials.json"))).toBe(false);
      rmSync(join(root, "output", EXECUTION), { recursive: true, force: true });
      mkdirSync(join(root, "output", EXECUTION), { recursive: true });
    }
  },
);

test.skipIf(!linux)("an existing link at a session path is refused, not followed", async () => {
  const { root, project, sessionFile, saved, execute } = await fixture();
  mkdirSync(project, { recursive: true });
  writeFileSync(join(root, "target.txt"), "untouched");
  symlinkSync(join(root, "target.txt"), sessionFile);
  const { trace, restores } = await execute({ bundle: bundleOf(saved) });
  expect(trace.methods).not.toContain("session/load");
  expect(restores).toEqual([{ type: "session_restore", restored: false, reason: "unpack" }]);
  expect(readFileSync(join(root, "target.txt"), "utf8")).toBe("untouched");
});

test.skipIf(!linux)("a run that did not move never restores or reports", async () => {
  const { saved, execute, restoredFiles } = await fixture();
  const { trace, restores } = await execute({ bundle: bundleOf(saved), restore: false });
  expect(trace.methods).toContain("session/new");
  expect(restoredFiles()).toEqual([]);
  expect(restores).toEqual([]);
});

async function commandFixture(mode = "export") {
  const { home, root, output, execute } = await fixture();
  const sessionProgram = join(root, "session-cli");
  writeFileSync(
    sessionProgram,
    `#!/bin/sh
set -eu
echo "$1" >> "$HOME/calls"
case "$1" in
  export) printf 'history for %s' "$2";;
  fail) printf 'partial'; exit 1;;
  hang) exec tail -f /dev/null;;
  delete) exit 1;;
  import) cp "$2" "$HOME/imported";;
  noop) exit 0;;
esac
`,
    { mode: 0o700 },
  );
  return {
    home,
    output,
    async turn(bundle?: Buffer, stored?: Buffer, noOp = false) {
      return execute({
        bundle: bundle ?? Buffer.alloc(0),
        stored: bundle ? stored : null,
        restore: !!bundle,
        script: { sessionId: bundle ? "new-session" : SESSION, loadFile: join(home, "imported") },
        plugin: {
          sessionProgram,
          sessionCommandMs: mode === "hang" ? 100 : undefined,
          sessionSnapshotMaxBytes: mode === "exceed the size limit" ? 8 : undefined,
          sessionSupport: () => ({
            kind: "commands",
            validId: (id) => id === SESSION,
            exportArgs: ({ sessionId }) => [
              mode === "exceed the size limit" ? "export" : mode,
              sessionId,
            ],
            importArgs: (_, file) => [["delete"], [noOp ? "noop" : "import", file]],
          }),
        },
      });
    },
  };
}

test.skipIf(!linux)(
  "a command plugin exports, then imports after a nonzero delete on another runner",
  async () => {
    const source = await commandFixture();
    const first = await source.turn();
    expect(first.result.run.stopReason).toBe("end_turn");
    const bytes = readFileSync(join(source.output, "session.ndjson.gz"));
    const target = await commandFixture();
    const { trace, restores } = await target.turn(bytes);
    expect(readFileSync(join(target.home, "calls"), "utf8")).toBe("delete\nimport\nexport\n");
    expect(trace.loadedFile).toBe("history for " + SESSION);
    expect(restores).toEqual([{ type: "session_restore", restored: true }]);
  },
);

test.skipIf(!linux)(
  "a successful import exit code without a working session falls back to a new turn",
  async () => {
    const target = await commandFixture();
    const { trace, restores } = await target.turn(
      bundleOf([{ path: "export.json", data: "old" }]),
      undefined,
      true,
    );
    expect(trace.methods).toContain("session/load");
    expect(trace.methods).toContain("session/new");
    expect(restores).toEqual([{ type: "session_restore", restored: false, reason: "load" }]);
  },
);

test.skipIf(!linux)("a corrupt command snapshot never runs the preliminary delete", async () => {
  const target = await commandFixture();
  const bytes = bundleOf([{ path: "export.json", data: "old" }]);
  const { restores } = await target.turn(bytes, Buffer.alloc(bytes.length));
  expect(restores).toEqual([{ type: "session_restore", restored: false, reason: "integrity" }]);
  expect(existsSync(join(target.home, "calls"))).toBe(false);
});

for (const mode of ["fail", "hang", "exceed the size limit"])
  test.skipIf(!linux)(`an export command can ${mode} without losing the turn`, async () => {
    const source = await commandFixture(mode);
    const { result } = await source.turn();
    expect(result.run.stopReason).toBe("end_turn");
    expect(existsSync(join(source.output, "session.ndjson.gz"))).toBe(false);
    expect(existsSync(join(source.output, "session.json"))).toBe(false);
  });

const openId = "ses_d59bbd919ffeQa22cUu8a8hNWj";
async function openCodeHome() {
  const f = await fixture("opencode", openId);
  const sessionProgram = join(f.root, "opencode");
  const history = join(f.home, openId);
  writeFileSync(
    sessionProgram,
    `#!/bin/sh
set -eu
test "$1" = session && test "$3" = --standalone || exit 2
case "$2" in
  export) test -z "\${OPENROUTER_API_KEY:-}" || exit 2; cat "$HOME/$4";;
  delete) rm "$HOME/$4" "$HOME/child";;
  import)
    test "$4" = --directory && test -d "$5" || exit 2
    if test -f "$HOME/${openId}"; then echo "Session already exists" >&2; exit 0; fi
    cp "$6" "$HOME/${openId}"
    echo "Imported session: ${openId}";;
esac
`,
    { mode: 0o700 },
  );
  const turn = (bundle?: Buffer, older = false) =>
    f.execute({
      bundle: bundle ?? Buffer.alloc(0),
      restore: !!bundle,
      stored: bundle ?? null,
      script: { sessionId: bundle ? "new-session" : openId, loadFile: history },
      plugin: { sessionProgram, ...(older ? { sessionSupport: () => undefined } : {}) },
    });
  return { ...f, turn, history };
}

for (const signIn of ["subscription", "api_key", "google-ai-plan"]) {
  test.skipIf(!linux)(
    `OpenCode ${signIn} exports only the conversation and restores in another home`,
    async () => {
      const source = await openCodeHome();
      const secret = "fake-" + signIn + "-secret";
      if (signIn === "api_key") {
        mkdirSync(join(source.home, ".paws"), { recursive: true });
        writeFileSync(
          join(source.home, ".paws/api-key.json"),
          JSON.stringify({ kind: signIn, agent: "opencode", key: secret }),
        );
      } else {
        mkdirSync(join(source.home, ".local/share/opencode"), { recursive: true });
        writeFileSync(
          join(source.home, ".local/share/opencode/opencode.db"),
          JSON.stringify({
            integration: signIn === "subscription" ? "opencode" : signIn,
            type: "oauth",
            access: secret,
          }),
        );
      }
      const content = JSON.stringify({ info: { id: openId }, messages: ["earlier prompt"] });
      writeFileSync(source.history, content);
      expect((await source.turn()).result.run.stopReason).toBe("end_turn");
      const bytes = readFileSync(join(source.output, "session.ndjson.gz"));
      const entry = JSON.parse(gunzipSync(bytes).toString()) as Entry;
      expect(entry.path).toBe("export.json");
      const data = Buffer.from(entry.data, "base64").toString();
      expect(data).not.toContain(secret);
      expect(data).toEqual(content);
      const target = await openCodeHome();
      writeFileSync(join(target.home, "ses_another"), "another");
      const { trace, restores } = await target.turn(bytes);
      expect(trace.loadedFile).toEqual(content);
      expect(restores).toEqual([{ type: "session_restore", restored: true }]);
      expect(readFileSync(join(target.home, "ses_another"), "utf8")).toBe("another");
    },
  );
}

test.skipIf(!linux)(
  "an older runner without OpenCode session support still completes the turn",
  async () => {
    const target = await openCodeHome();
    const { result, trace, restores } = await target.turn(
      bundleOf([{ path: "export.json", data: "{}" }]),
      true,
    );
    expect(trace.methods).toContain("session/new");
    expect(trace.methods).not.toContain("session/load");
    expect(result.run.stopReason).toBe("end_turn");
    expect(restores).toEqual([{ type: "session_restore", restored: false, reason: "unpack" }]);
  },
);

for (const children of [true, false])
  test.skipIf(!linux)(
    `OpenCode leaves an existing session intact when children are ${children ? "present" : "unknown"}`,
    async () => {
      const target = await openCodeHome();
      writeFileSync(target.history, "older");
      const child = join(target.home, "child");
      if (children) writeFileSync(child, "preserve");
      const { result, trace, restores } = await target.turn(
        bundleOf([{ path: "export.json", data: "newer" }]),
      );
      expect(result.run.stopReason).toBe("end_turn");
      expect(trace.methods).toContain("session/new");
      expect(trace.methods).not.toContain("session/load");
      expect(restores).toEqual([{ type: "session_restore", restored: false, reason: "unpack" }]);
      expect(readFileSync(target.history, "utf8")).toBe("older");
      if (children) expect(readFileSync(child, "utf8")).toBe("preserve");
    },
  );

const vm = linux && existsSync("/dev/shm");
const owners = {
  runnerUid: -1,
  agentUid: process.getuid?.() ?? 0,
  agentGid: process.getgid?.() ?? 0,
};
for (const [mode, fromPackage] of [
  ...["restore", "busy", "full", "load", "legacy-64m"].map((name) => [name, false] as const),
  ...["restore", "full", "load", "untested"].map((name) => [name, true] as const),
])
  test.skipIf(!vm)(
    `OpenCode issue VM${fromPackage ? " from a package" : ""}: ${mode} imports before load or starts once at the saved commit`,
    async () => {
      const vmHome = mkdtempSync("/dev/shm/paws-open-");
      roots.push(vmHome);
      const f = await fixture("opencode", openId, vmHome);
      const { certificate } = await initializeRunnerAuthority(join(f.root, "issuer"));
      const sessionProgram = join(f.root, "opencode");
      const otherId = "01J00000000000000000000003";
      const other = (await prepareOpenCodeExecution(vmHome, owners, otherId, true))!;
      writeFileSync(other.env.OPENCODE_DB, "unrelated");
      const content = JSON.stringify({
        info: { id: openId },
        messages: ["previous turn", { type: "tool" }, { type: "file" }],
      });
      const limit = 16 * 1024 * 1024 + Math.ceil(2.25 * Buffer.byteLength(content));
      const legacyCapacity = 64 * 1024 * 1024;
      const otherUsage = 48 * 1024 * 1024;
      const execution = (await prepareOpenCodeExecution(vmHome, owners, EXECUTION, true, () =>
        mode === "legacy-64m" ? legacyCapacity - otherUsage : limit - (mode === "busy" ? 1 : 0),
      ))!;
      writeFileSync(
        sessionProgram,
        `#!/bin/sh
set -eu
case "$1" in ${agentCommand(f.root)} esac
test "$OPENCODE_DB" = "${execution.env.OPENCODE_DB}"
test "$XDG_DATA_HOME" = "${execution.env.XDG_DATA_HOME}"
test "$XDG_STATE_HOME" = "${execution.env.XDG_STATE_HOME}"
case "$2" in
  export) echo '{"messages":["saved turn"]}';;
  import)
    if test ${mode} = full; then echo partial > "$OPENCODE_DB"; echo SQLITE_FULL >&2; exit 1; fi
    cp "$6" "$OPENCODE_DB"
    echo "Imported session: ${openId}";;
esac
`,
        { mode: 0o700 },
      );
      const { result, trace, restores, events } = await f.execute({
        bundle: bundleOf([{ path: "export.json", data: content }]),
        certificate,
        script: {
          loadFile: execution.env.OPENCODE_DB,
          sessionId: openId,
          ...(mode === "load" ? { loadError: "Incompatible session" } : {}),
        },
        plugin: { openCodeExecution: execution, ...(fromPackage ? {} : { sessionProgram }) },
        ...(fromPackage
          ? {
              fromPackage: {
                program: sessionProgram,
                sessionVersions: mode === "untested" ? ["2.6.2"] : ["2.6.3"],
              },
            }
          : {}),
      });
      expect(result.run.stopReason).toBe("end_turn");
      expect(readFileSync(join(trace.sessionCwd!, "original.txt"), "utf8")).toBe("original");
      const cache = join(vmHome, ".paws-account-caches", basename(f.home));
      const tmp = join(f.root, "work", ".paws", "runs", EXECUTION, "tmp");
      expect(trace.temp).toEqual([tmp, tmp, tmp]);
      expect(trace.openCodePaths).toEqual({
        XDG_CACHE_HOME: cache,
        XDG_DATA_HOME: execution.env.XDG_DATA_HOME,
        XDG_STATE_HOME: execution.env.XDG_STATE_HOME,
        OPENCODE_DB: execution.env.OPENCODE_DB,
        BUN_INSTALL_CACHE_DIR: join(cache, "bun"),
        npm_config_cache: join(cache, "npm"),
        PIP_CACHE_DIR: join(cache, "pip"),
      });
      if (mode === "restore") {
        expect(trace.loadedFile).toBe(content);
        expect(JSON.stringify(trace.prompts)).not.toContain("Recovery note");
        expect(restores).toEqual([{ type: "session_restore", restored: true }]);
      } else if (mode === "load" || mode === "untested") {
        expect(trace.methods.filter((m) => m === "session/new")).toHaveLength(1);
        expect(trace.methods.includes("session/load")).toBe(mode === "load");
        expect(JSON.stringify(trace.prompts)).toContain("Recovery note for a fresh session");
        expect(restores).toEqual([{ type: "session_restore", restored: false, reason: "load" }]);
      } else {
        expect(trace.methods.filter((m) => m === "session/new")).toHaveLength(1);
        expect(trace.methods).not.toContain("session/load");
        expect(JSON.stringify(trace.prompts)).toContain(
          "saved session exceeded the remaining temporary storage",
        );
        expect(restores).toEqual([{ type: "session_restore", restored: false, reason: "unpack" }]);
        expect(events).toContainEqual({
          type: "progress",
          notice: true,
          text: "The saved OpenCode session exceeded the remaining temporary storage on the VM.",
        });
      }
      expect(existsSync(execution.directory)).toBe(false);
      expect(readFileSync(other.env.OPENCODE_DB, "utf8")).toBe("unrelated");
      expect(existsSync(join(f.output, "session.json"))).toBe(true);
      other.finish();
    },
  );

for (const interrupted of [false, true])
  test.skipIf(!vm)(
    interrupted
      ? "an interrupted private handoff fails closed before cleanup"
      : "a cancelled OpenCode turn returns its sign-in and removes the execution without exporting",
    async () => {
      const vmHome = mkdtempSync("/dev/shm/paws-cancel-");
      roots.push(vmHome);
      const f = await fixture("opencode", openId, vmHome);
      const execution = (await prepareOpenCodeExecution(vmHome, owners, EXECUTION, true))!;
      const { certificate } = await initializeRunnerAuthority(join(f.root, "issuer"));
      const returned = join(f.home, ".paws-returned", EXECUTION);
      if (interrupted) mkdirSync(returned, { recursive: true });
      const secret = "synthetic-key-2477";
      mkdirSync(join(f.home, ".paws"), { recursive: true });
      writeFileSync(
        join(f.home, ".paws/api-key.json"),
        JSON.stringify({ kind: "api_key", agent: "opencode", key: secret }),
      );
      const pending = f.execute({
        bundle: Buffer.alloc(0),
        restore: false,
        stored: null,
        certificate,
        script: { sessionId: openId, steps: [{ type: "end", stopReason: "cancelled" }] },
        plugin: { openCodeExecution: execution },
      });
      if (interrupted) {
        await expect(pending).rejects.toThrow("sign-in return or cleanup could not be verified");
        expect(existsSync(execution.directory)).toBe(true);
        expect(existsSync(join(f.output, "result.json"))).toBe(false);
      } else {
        const { result } = await pending;
        expect(result.run.stopReason).toBe("cancelled");
        expect(existsSync(execution.directory)).toBe(false);
        expect(readFileSync(returned, "utf8")).not.toContain(secret);
      }
      expect(existsSync(join(f.output, "session.json"))).toBe(false);
      expect(readFileSync(join(f.output, "events.jsonl"), "utf8")).not.toContain(secret);
    },
  );

test.skipIf(!vm)(
  "an OpenCode package sets up its own database, renews its sign-in and keeps a failed export out",
  async () => {
    const vmHome = mkdtempSync("/dev/shm/paws-package-");
    roots.push(vmHome);
    const f = await fixture("opencode", openId, vmHome);
    const execution = (await prepareOpenCodeExecution(vmHome, owners, EXECUTION, true))!;
    const { certificate } = await initializeRunnerAuthority(join(f.root, "issuer"));
    mkdirSync(join(f.home, ".paws"), { recursive: true });
    const access = "synthetic-access-4678";
    writeFileSync(
      join(f.home, ".paws/opencode-credential.json"),
      JSON.stringify({ type: "oauth", access, refresh: "", expires: Date.now() + 3_600_000 }),
    );
    const program = join(f.root, "opencode");
    const setup = join(f.root, "setup.ts");
    writeFileSync(
      setup,
      `import { Database } from "bun:sqlite";
new Database(process.env.OPENCODE_DB, { create: true }).run(
  "CREATE TABLE credential (id text PRIMARY KEY, integration_id text, label text NOT NULL, value text NOT NULL, active integer, time_created integer, time_updated integer)",
);`,
    );
    writeFileSync(
      program,
      `#!/bin/sh
set -eu
case "$1" in
  ${agentCommand(f.root)}
  auth) echo "$*" >> ${f.root}/calls; exec ${process.execPath} ${setup};;
  session) echo "$2" >> ${f.root}/calls; echo partial; exit 1;;
esac
`,
      { mode: 0o700 },
    );
    const { result } = await f.execute({
      bundle: Buffer.alloc(0),
      restore: false,
      stored: null,
      certificate,
      fromPackage: { program },
      script: { sessionId: openId },
      plugin: { openCodeExecution: execution },
    });
    expect(result.run.stopReason).toBe("end_turn");
    expect(readFileSync(join(f.root, "calls"), "utf8")).toBe("auth list --standalone\nexport\n");
    expect(existsSync(join(f.output, "session.json"))).toBe(false);
    expect(existsSync(execution.directory)).toBe(false);
    expect(readFileSync(join(f.output, "events.jsonl"), "utf8")).not.toContain(access);
  },
);

test.skipIf(!linux)("only an approved package may be given a saved session", async () => {
  const { restoring } = await fixture("opencode", openId);
  const { implementation, ...foreign } = opencodePackage({});
  expect(RunnerCommandSchema.safeParse(restoring({ ...foreign, implementation })).success).toBe(
    true,
  );
  expect(RunnerCommandSchema.safeParse(restoring(foreign)).success).toBe(false);
});
