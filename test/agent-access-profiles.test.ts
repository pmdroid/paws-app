import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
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
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountAgentEnv, agentAccessProfile, git, minimalAgentEnv } from "../src/acp";
import { publishRunnerAnswer } from "../src/runner-answers";
import { publishRunnerJob, runnerAgentCredentials } from "../src/runner-execution";
import { RunnerCommandSchema, RunnerPluginAgentTargetSchema } from "../src/runner-protocol";
import { executeRunnerCommand, runRunnerWorker } from "../src/runner-worker";
import { launchOf, packaged, withReview } from "./agent-package";
import { serverIdentity } from "./local/runner-daemon";
import { RUNNER_ACCOUNT } from "./runner-account-home";
import { waitFor } from "./wait-for";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function directory() {
  const root = mkdtempSync(join(tmpdir(), "paws-access-"));
  roots.push(root);
  return root;
}

const agents = [
  ["claude", "ANTHROPIC_API_KEY", []],
  ["codex", "OPENAI_API_KEY", []],
  ["opencode", "OPENROUTER_API_KEY", ["acp"]],
] as const;

test.each(agents)("%s gets the host's plain settings and only its own key", (agent, variable) => {
  const home = directory();
  mkdirSync(join(home, ".paws"));
  writeFileSync(
    join(home, ".paws/api-key.json"),
    JSON.stringify({ kind: "api_key", agent, key: "sk-own" }),
  );
  const host = {
    HOME: home,
    PATH: "/usr/bin",
    GH_TOKEN: "secret",
    GITHUB_TOKEN: "secret",
    ANTHROPIC_API_KEY: "host",
    OPENAI_API_KEY: "host",
    OPENROUTER_API_KEY: "host",
    CLAUDE_CODE_OAUTH_TOKEN: "host",
    SSH_AUTH_SOCK: "/run/agent",
  };
  expect({ ...minimalAgentEnv(host), ...accountAgentEnv(agent, home) }).toEqual({
    HOME: home,
    PATH: "/usr/bin",
    [variable]: "sk-own",
  });
});

test("a package cannot name a variable, a folder, a hook or a skill", () => {
  const target = packaged("claude", []);
  expect(RunnerPluginAgentTargetSchema.safeParse(target).success).toBe(true);
  for (const extra of [
    { env: { GH_TOKEN: "x" } },
    { folders: [".ssh"] },
    { variables: ["X"] },
    { hooks: ["stop.sh"] },
    { skills: ["deploy"] },
  ]) {
    const program = { ...target.program, ...extra };
    expect(RunnerPluginAgentTargetSchema.safeParse({ ...target, program }).success).toBe(false);
  }
  for (const agent of ["toString", "sample-agent"])
    expect(agentAccessProfile(agent)).toBeUndefined();
});

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const reviewTool = (root: string) => `#!${process.execPath}
require("node:fs").writeFileSync("${root}/review.json", JSON.stringify({
  argv: process.argv.slice(2),
  key: process.env.OPENAI_API_KEY ?? process.env.ANTHROPIC_API_KEY,
}));
process.stdout.write(require("node:fs").readFileSync("${root}/events.txt", "utf8"));
`;
function install(root: string, target: ReturnType<typeof packaged>, review = false) {
  const { agent, id, version } = target;
  const folder = join(root, "opt/plugin-agents", agent);
  const source = "#!/usr/bin/env node\n";
  mkdirSync(join(folder, version), { recursive: true });
  mkdirSync(join(root, "opt/plugin-bin"), { recursive: true });
  writeFileSync(join(folder, version, "acp.js"), source);
  symlinkSync("acp.js", join(folder, version, ".paws-program"));
  symlinkSync(version, join(folder, "current"));
  writeFileSync(
    join(root, "opt/plugin-bin", agent),
    `#!/bin/sh\nexec ${process.execPath} ${fakeAgent} ${root}/trace.json ${root}/script.json\n`,
    { mode: 0o755 },
  );
  const sum = (text: string) => createHash("sha256").update(text).digest("hex");
  if (review) {
    const launcher = join(root, "opt/plugin-review-bin", agent);
    mkdirSync(join(root, "opt/plugin-review-bin"));
    writeFileSync(launcher, reviewTool(root), { mode: 0o755 });
    writeFileSync(join(folder, version, "review"), reviewTool(root), { mode: 0o755 });
    symlinkSync("review", join(folder, version, ".paws-review"));
  }
  const start = {
    adapter: sum(source),
    ...(review ? { review: sum(reviewTool(root)) } : {}),
  };
  const request = { id, version, status: "installed", start };
  writeFileSync(
    join(root, "status.json"),
    JSON.stringify({ format: 1, agents: { [agent]: { request } } }),
  );
}

const EXECUTION = "01J0000000000000000000TRN0";
const linux = process.platform === "linux" && process.getuid?.() !== 0;

async function turn(
  agent: (typeof agents)[number][0],
  options: {
    args: readonly string[];
    package: boolean;
    signedIn?: boolean;
    review?: { events: string; tool: boolean };
  },
) {
  const root = directory();
  const uid = process.getuid!();
  const gid = process.getgid!();
  const spool = { root: join(root, "spool"), runnerUid: uid, agentGid: gid };
  const results = { root: join(root, "results"), agentUid: uid, resultsGid: gid };
  for (const [path, mode] of [
    [spool.root, 0o750],
    [results.root, 0o770],
    [join(root, "home"), 0o700],
  ] as const) {
    mkdirSync(path);
    chmodSync(path, mode);
  }
  const source = join(root, "source");
  await git(["init", "-b", "main", source]);
  writeFileSync(join(source, "original.txt"), "original");
  await git(["-C", source, "add", "."]);
  const author = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
  await git(["-C", source, ...author, "commit", "-m", "initial"]);
  const base = (await git(["-C", source, "rev-parse", "HEAD"])).trim();
  writeFileSync(join(source, "original.txt"), "changed");
  await git(["-C", source, ...author, "commit", "-am", "change"]);
  const baseSha = (await git(["-C", source, "rev-parse", "HEAD"])).trim();
  const repositoryBundle = join(root, "source.bundle");
  await git(["-C", source, "bundle", "create", repositoryBundle, "--all"]);
  chmodSync(repositoryBundle, 0o600);
  const skills = join(root, "skills");
  for (const folder of [".claude/skills/deploy", ".codex/skills/deploy"]) {
    mkdirSync(join(skills, folder), { recursive: true });
    writeFileSync(join(skills, folder, "SKILL.md"), "Deploy");
  }
  const { review } = options;
  const target = review ? withReview(packaged(agent, options.args)) : packaged(agent, options.args);
  install(root, target, review?.tool);
  if (review) writeFileSync(join(root, "events.txt"), review.events);
  writeFileSync(
    join(root, "script.json"),
    JSON.stringify({
      steps: [
        {
          type: "spawn",
          wait: true,
          command: "/bin/sh",
          args: [
            "-c",
            `{ cat "$CODEX_HOME/hooks.json"; ls "$CODEX_HOME/skills"; } > ${root}/codex.txt 2>/dev/null; true`,
          ],
        },
        { type: "end" },
      ],
    }),
  );
  const home = join(root, "home");
  runnerAgentCredentials(home).write(RUNNER_ACCOUNT, agent, [
    {
      path: ".paws/api-key.json",
      data: Buffer.from(JSON.stringify({ kind: "api_key", agent, key: "sk-own" })).toString(
        "base64",
      ),
    },
  ]);
  const now = Date.now();
  const command = RunnerCommandSchema.parse({
    id: "work-1",
    type: review ? "review" : "run",
    runnerId: "box",
    workspaceId: "ws",
    runId: "01J0000000000000000000RUN3",
    itemId: "item",
    generation: 1,
    issuedAt: now,
    expiresAt: now + 60_000,
    repository: { id: "fixture/repository", baseSha },
    account: RUNNER_ACCOUNT,
    profile: { agent, model: review ? "review-model" : null },
    ...(review ? { agentPackage: target, reviewCommand: { base } } : {}),
    ...(review
      ? {}
      : {
          hooks: [
            {
              id: "format",
              event: "after_edit",
              matcher: null,
              command: "true",
              timeoutSeconds: 5,
              skill: null,
              agents: ["claude", "codex"],
            },
          ],
          checkpoint: false,
        }),
    ...(options.package && !review
      ? {
          provider: launchOf(target),
        }
      : {}),
    prompt: "Implement the issue",
  });
  if (command.type !== "run" && command.type !== "review") throw new Error("Expected agent work");
  const credentials = { certificate: (await serverIdentity(join(root, "keys"))).cert };
  const job = {
    executionId: EXECUTION,
    command,
    ...(options.signedIn === false ? {} : { credentials }),
  };
  const shared = { home, workRoot: join(root, "work"), skills };
  let run;
  if (options.package) {
    publishRunnerJob(spool, job, { repositoryBundle });
    let finished = false;
    const running = runRunnerWorker({
      ...shared,
      executionId: EXECUTION,
      spool,
      results,
      pluginInstallation: { base: join(root, "opt"), status: join(root, "status.json") },
    }).finally(() => {
      finished = true;
    });
    const events = join(results.root, EXECUTION, "events.jsonl");
    const answered = new Set<string>();
    await waitFor(
      () => {
        if (!existsSync(events)) return finished;
        for (const line of readFileSync(events, "utf8").split("\n").slice(0, -1)) {
          const { type, requestId } = JSON.parse(line);
          if (type !== "closeout_policy" || answered.has(requestId)) continue;
          publishRunnerAnswer(spool, EXECUTION, { requestId, answer: "{}" });
          answered.add(requestId);
        }
        return finished;
      },
      { timeoutMs: 15_000 },
    );
    run = await running;
  } else {
    const outputDirectory = join(results.root, EXECUTION);
    mkdirSync(outputDirectory, { mode: 0o770 });
    run = await executeRunnerCommand({
      ...shared,
      job,
      outputDirectory,
      repositoryBundle,
      resultsGid: gid,
      launch: { command: join(root, "opt/plugin-bin", agent), args: [...options.args] },
    });
  }
  const read = (name: string) => {
    const path = join(root, name);
    return existsSync(path) ? readFileSync(path, "utf8").replaceAll(root, "ROOT") : "";
  };
  const trace = read("trace.json");
  const reviewed = read("review.json");
  return {
    ...run.run,
    base,
    head: baseSha,
    trace: trace && JSON.parse(trace),
    codex: read("codex.txt"),
    reviewed: reviewed && JSON.parse(reviewed),
  };
}

test.skipIf(!linux).each(agents)(
  "a %s package gets the built-in agent's sign-in, hooks and skills",
  async (agent, _variable, args) => {
    const [builtin, fromPackage] = await Promise.all([
      turn(agent, { args, package: false }),
      turn(agent, { args, package: true }),
    ]);
    expect(builtin.errorMessage).toBeUndefined();
    expect(fromPackage.errorMessage).toBeUndefined();
    expect(fromPackage.stopReason).toBe("end_turn");
    expect(fromPackage.trace.env).toEqual(builtin.trace.env);
    expect(fromPackage.trace.sessionMeta).toEqual(builtin.trace.sessionMeta);
    expect(fromPackage.codex).toBe(builtin.codex);
    const hooks =
      agent === "claude"
        ? JSON.stringify(fromPackage.trace.sessionMeta)
        : agent === "codex"
          ? fromPackage.codex
          : null;
    if (hooks !== null) {
      expect(hooks).toContain("closeout-stop.ts");
      expect(hooks).toContain("workspace-hook-0");
      expect(hooks).toContain(agent === "claude" ? "ROOT/skills" : "deploy");
    } else expect(fromPackage.trace.env.openRouterApiKey).toBe("sk-own");
  },
);

test.skipIf(!linux).each(agents)(
  "a %s package starts only with its fixed arguments and a sign-in",
  async (agent, _variable, args) => {
    const [asked, signedOut] = await Promise.all([
      turn(agent, { args: [...args, "--dangerously-skip-permissions"], package: true }),
      turn(agent, { args, package: true, signedIn: false }),
    ]);
    expect(asked.errorMessage).toContain("asks for more than Paws allows");
    expect(signedOut.errorMessage).toContain(`No sign-in for ${agent} account`);
    for (const refused of [asked, signedOut]) {
      expect(refused.agentExited).toBe(false);
      expect(refused.trace).toBe("");
    }
  },
);

const reviews = {
  codex: [
    { type: "thread.started", thread_id: "thread-1" },
    { type: "item.completed", item: { type: "agent_message", text: "[]" } },
    {
      type: "turn.completed",
      usage: {
        input_tokens: 10,
        cached_input_tokens: 4,
        output_tokens: 5,
        reasoning_output_tokens: 0,
      },
    },
  ],
  claude: [
    { type: "system", subtype: "init", session_id: "session-1", model: "review-model" },
    {
      type: "result",
      is_error: false,
      result: "[]",
      usage: {
        input_tokens: 6,
        cache_read_input_tokens: 4,
        cache_creation_input_tokens: 0,
        output_tokens: 5,
      },
    },
  ],
};
test.skipIf(!linux).each(["claude", "codex"] as const)(
  "a review by a %s package runs only the package's own review tool",
  async (agent) => {
    const lines = reviews[agent].map((event) => JSON.stringify(event));
    const start = (events: string[], tool = true) =>
      turn(agent, {
        args: [],
        package: true,
        review: { events: events.map((line) => `${line}\n`).join(""), tool },
      });
    const [done, cut, missing] = await Promise.all([
      start(lines),
      start(lines.slice(0, -1)),
      start(lines, false),
    ]);
    expect(done.errorMessage).toBeUndefined();
    expect(done.stopReason).toBe("end_turn");
    expect(done.usage?.tokens).toMatchObject({ input: 6, cachedRead: 4, output: 5, total: 15 });
    expect(done.reviewed.key).toBe("sk-own");
    expect(done.reviewed.argv.join(" ")).toContain(done.base);
    expect(done.trace).toBe("");
    expect(cut.stopReason).toBe("error");
    expect(cut.errorMessage).toContain("ended before its review was complete");
    expect(missing.errorMessage).toContain("has no review tool for this machine");
    expect(missing.reviewed).toBe("");
  },
);
