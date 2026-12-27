import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitIn, ownersFolder } from "../../test/local-folder";
import { serverIdentity } from "../../test/local/runner-daemon";
import { RUNNER_ACCOUNT, signInRunnerAccount } from "../../test/runner-account-home";
import { waitFor } from "../../test/wait-for";
import { ZodError } from "zod";
import { runnerAgentCredentials, type RunnerJob } from "../runner-execution";
import { executeRunnerCommand } from ".";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

const model = "recursive/flint-v1.1:free";
const route = {
  agent: "codex",
  method: "openrouter",
  model,
  revision: 1,
  accountId: RUNNER_ACCOUNT.accountId,
} as const;
const account = { ...RUNNER_ACCOUNT, route };
const profile = { agent: route.agent, model };
const key = "synthetic-route-only";
const executionId = "01J00000000000000000000009";
const common = {
  id: "command",
  runnerId: "runner",
  workspaceId: "workspace",
  issuedAt: 1,
  account,
  profile,
};

async function fixture(config?: string) {
  const root = mkdtempSync(join(tmpdir(), "paws-codex-route-"));
  roots.push(root);
  const home = join(root, "home");
  const workRoot = join(root, "work");
  const outputDirectory = join(root, "output");
  for (const dir of [home, workRoot, outputDirectory]) mkdirSync(dir);
  const user = signInRunnerAccount(home, "codex", account);
  mkdirSync(join(user, ".paws"), { recursive: true });
  writeFileSync(
    join(user, ".paws/api-key.json"),
    JSON.stringify({ kind: "api_key", agent: "codex", key, route }),
  );
  writeFileSync(join(user, ".codex/config.toml"), 'model="gpt-5.6-luna"\nmodel_provider="openai"');
  const { path, head: base } = await ownersFolder(
    join(root, "source"),
    config ? { ".codex/config.toml": config } : {},
  );
  await gitIn(path, "commit", "-m", "head");
  const baseSha = await gitIn(path, "rev-parse", "HEAD");
  const repositoryBundle = join(root, "repository.bundle");
  await gitIn(path, "bundle", "create", repositoryBundle, "--all");
  chmodSync(repositoryBundle, 0o600);
  const credentials = { certificate: (await serverIdentity(join(root, "keys"))).cert };
  const work = {
    ...common,
    expiresAt: Date.now() + 60_000,
    runId: "run",
    itemId: "item",
    generation: 1,
    repository: { id: "acme/repo", baseSha },
    prompt: "Check this change.",
  };
  const run = { ...work, type: "run", checkpoint: false } as const;
  const review = { ...work, type: "review", reviewCommand: { base } } as const;
  const log = join(root, "calls.jsonl");
  const cli = join(root, "codex.js");
  const script = join(root, "script.json");
  const trace = join(root, "trace.json");
  writeFileSync(
    cli,
    `#!${process.execPath}
const fs=require("node:fs");
const home=process.env.CODEX_HOME;
const config=Bun.TOML.parse(fs.readFileSync(home+"/config.toml","utf8"));
const argv=process.argv.slice(2);
const phase=argv[0]==="exec"?argv[1] : "acp";
const call={
  home,phase,provider:process.env.MODEL_PROVIDER,
  keyPresent:!!process.env.OPENAI_API_KEY,
  override:!!(process.env.OPENAI_BASE_URL||process.env.HTTPS_PROXY||process.env.CODEX_CONFIG),
  config,
  cliModel:argv.includes("--model")?argv[argv.indexOf("--model")+1]:undefined,
};
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(call)+"\\n");
if(phase!=="acp"){
  console.log(JSON.stringify({type:"thread.started",thread_id:"review-session"}));
  console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:phase==="review"?"Please reformat":"[]"}}));
  console.log(JSON.stringify({type:"turn.completed"}));
}
`,
    { mode: 0o700 },
  );
  const execute = (command: RunnerJob["command"], signal?: AbortSignal) => {
    writeFileSync(
      script,
      JSON.stringify({
        model: "native-alias",
        models: ["native-alias"],
        steps: [{ type: signal ? "hang" : "end" }],
      }),
    );
    return executeRunnerCommand({
      job: { executionId, credentials, command },
      repositoryBundle: command.type === "probe" ? undefined : repositoryBundle,
      outputDirectory,
      workRoot,
      home,
      signal,
      resultsGid: process.getgid!(),
      launch: {
        command: process.execPath,
        args: [
          "--no-env-file",
          "--preload",
          cli,
          join(import.meta.dir, "../acp/testing/fake-agent.ts"),
          trace,
          script,
        ],
        env: {
          HTTPS_PROXY: "https://example.invalid",
          OPENAI_BASE_URL: "https://example.invalid",
          CODEX_CONFIG: "wrong",
        },
      },
      providerCli: () => cli,
    });
  };
  const calls = () =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const returned = () =>
    existsSync(join(outputDirectory, "credentials.json")) ||
    !!runnerAgentCredentials(home).readReturned?.(account, executionId);
  return { run, review, execute, calls, log, trace, outputDirectory, returned };
}

for (const type of ["run", "review"] as const)
  test(
    "Codex " + type + " pins the primary and auxiliary model settings throughout the turn",
    async () => {
      const f = await fixture();
      const result = await f.execute(f[type]);
      expect(result.run.stopReason, result.run.errorMessage).toBe("end_turn");
      const calls = f.calls();
      expect(calls.map((call) => call.phase)).toEqual(
        type === "run" ? ["acp"] : ["review", "resume"],
      );
      for (const call of calls) {
        expect(call.provider).toBe("openrouter");
        expect(call.keyPresent).toBe(true);
        expect(call.override).toBe(false);
        expect(call.config).toMatchObject({
          model,
          review_model: model,
          model_provider: "openrouter",
          agents: { default_subagent_model: model },
          memories: { extract_model: model, consolidation_model: model, generate_memories: false },
          model_providers: {
            openrouter: {
              base_url: "https://openrouter.ai/api/v1",
              wire_api: "responses",
              env_key: "OPENAI_API_KEY",
            },
          },
          features: {
            multi_agent: false,
            multi_agent_v2: false,
            memories: false,
            api_key_model_discovery: false,
          },
        });
        if (type === "review") expect(call.cliModel).toBe(model);
        expect(existsSync(call.home)).toBe(false);
      }
      expect(JSON.stringify({ result, calls })).not.toContain(key);
    },
    20_000,
  );

test("routed Codex rejects probes, fallback, other models and alternate endpoints before launch", async () => {
  const f = await fixture();
  const probe = { ...common, type: "probe", expiresAt: f.run.expiresAt } as const;
  for (const command of [
    probe,
    { ...f.review, fallback: true as const },
    { ...f.run, profile: { ...profile, model: "gpt-5.6-luna" } },
    { ...f.review, profile: { ...profile, model: "other/one:free" } },
    {
      ...f.review,
      profile: { ...profile, model: "other/one" },
      account: { ...account, route: { ...route, model: "other/one" } },
    },
    { ...f.run, account: { ...account, route: { ...route, base_url: "https://example.invalid" } } },
  ]) {
    await expect(f.execute(command)).rejects.toThrow(ZodError);
    expect(existsSync(f.log)).toBe(false);
    expect(existsSync(join(f.outputDirectory, ".worker-claim"))).toBe(false);
  }
}, 20_000);

for (const type of ["run", "review"] as const)
  test(
    "a repository provider override stops the routed " + type + " before launching Codex",
    async () => {
      const f = await fixture('model_provider="openai"');
      const result = await f.execute(f[type]);
      expect(result.run.stopReason).toBe("error");
      expect(result.run.errorMessage).toContain("Repository agent settings");
      expect(f.returned()).toBe(true);
      expect(existsSync(f.log)).toBe(false);
    },
    20_000,
  );

test("cancelling a routed Codex turn removes its private configuration", async () => {
  const f = await fixture();
  const controller = new AbortController();
  const running = f.execute(f.run, controller.signal);
  try {
    await Promise.race([
      running,
      waitFor(() => existsSync(f.trace), { what: "Codex ACP startup" }),
    ]);
    expect(existsSync(f.calls()[0].home)).toBe(true);
  } finally {
    controller.abort();
    await running;
  }
  expect((await running).run.cancelled).toBe(true);
  expect(f.returned()).toBe(true);
  expect(existsSync(f.calls()[0].home)).toBe(false);
}, 20_000);
