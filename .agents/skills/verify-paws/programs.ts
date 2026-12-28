import { stringify } from "smol-toml";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import claudeAgent from "../../../packages/plugin-claude/src";
import codexAgent from "../../../packages/plugin-codex/src";
import { agentTarget } from "../../../src/runner-protocol";
import type { AgentPrograms } from "../../../test/proofs/fixtures/standalone-vms";
import { relayImplementation } from "./relay-agent";
import { model } from "./router";

export const guestBubblewrap =
  "/opt/verification/codex-program/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/codex-resources/bwrap";

const declared = {
  claude: agentTarget(claudeAgent().program),
  codex: agentTarget(codexAgent().program),
};

export function agents() {
  const installed = Object.values(declared).map(({ agent, version, id }) => ({
    agent,
    version,
    status: "current" as const,
    target: id,
  }));
  return { installed: () => installed, apply() {} };
}

/* Why: Paws doesn't depend on the agents, so the trial installs the versions a runner installs. */
export function installAgent(root: string, agent: "claude" | "codex", env: Record<string, string>) {
  const folder = join(root, `${agent}-program`);
  mkdirSync(folder, { mode: 0o700 });
  const { lockfile } = declared[agent];
  const { workspaces } = Bun.JSONC.parse(lockfile) as { workspaces: { "": object } };
  writeFileSync(join(folder, "package.json"), JSON.stringify({ ...workspaces[""], private: true }));
  writeFileSync(join(folder, "bun.lock"), lockfile);
  const { exitCode, stderr } = Bun.spawnSync(
    [process.execPath, "install", "--frozen-lockfile", "--ignore-scripts", "--linker=hoisted"],
    { cwd: folder, env },
  );
  assert.equal(exitCode, 0, stderr.toString());
}

export function programs(
  root: string,
  node: string,
  url: string,
  token: string,
  bwrap = "/usr/bin/bwrap",
): AgentPrograms {
  const env = { PATH: dirname(node) + ":/usr/bin:/bin" };
  const config = {
    model,
    review_model: model,
    agents: { default_subagent_model: model },
    memories: { extract_model: model, consolidation_model: model },
    sandbox_mode: "read-only",
    model_provider: "openrouter",
    model_providers: {
      openrouter: {
        name: "OpenRouter",
        base_url: url + "/v1",
        wire_api: "responses",
        env_key: "OPENAI_API_KEY",
        supports_websockets: false,
        stream_max_retries: 0,
        request_max_retries: 0,
      },
    },
    web_search: "disabled",
  };
  const clients = bwrap === guestBubblewrap ? "/opt/verification" : root;
  const claude = join(clients, "claude-program/node_modules/.bin/claude-agent-acp");
  const codexPrograms = join(clients, "codex-program/node_modules/.bin");
  const codex = join(codexPrograms, "codex-acp");
  const cli = join(codexPrograms, "codex");
  const claudeEnv = {
    ANTHROPIC_BASE_URL: url,
    ANTHROPIC_API_KEY: token,
    ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_FABLE_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL: model,
    ENABLE_TOOL_SEARCH: "false",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
  };
  const codexEnv = {
    OPENAI_API_KEY: token,
    NO_BROWSER: "1",
    MODEL_PROVIDER: "openrouter",
    CODEX_CONFIG: JSON.stringify(config),
    INITIAL_AGENT_MODE: "read-only",
  };
  const run = (file: string, bin: string, settings: Record<string, string>) => {
    const path = join(root, file);
    const text = [
      "#!" + node,
      "delete process.env.CLAUDE_CODE_OAUTH_TOKEN",
      "delete process.env.ANTHROPIC_AUTH_TOKEN",
      "Object.assign(process.env," + JSON.stringify(settings) + ")",
      "process.argv[1]=" + JSON.stringify(bin),
      "import(process.argv[1])",
    ].join("\n");
    writeFileSync(path, text, { mode: 0o700, flag: "wx" });
    return path;
  };
  const home = join(root, "review");
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(join(home, "config.toml"), stringify(config));
  const review = run("review.cjs", cli, { OPENAI_API_KEY: token, CODEX_HOME: home });
  const probe = run("codex.cjs", codex, { ...codexEnv, CODEX_HOME: home });
  const implement = run("claude.cjs", claude, claudeEnv);
  const readOnly = [
    "/usr",
    "/etc/passwd",
    "/etc/group",
    "/etc/hosts",
    "/etc/nsswitch.conf",
    ...(bwrap === guestBubblewrap
      ? ["/opt/verification"]
      : [
          process.execPath,
          node,
          ...["package.json", "node_modules", "packages", "src"].map((part) =>
            join(process.cwd(), part),
          ),
        ]),
  ];
  return (command, account) => {
    const agent = "profile" in command ? command.profile.agent : null;
    let runAgent;
    if (command.type === "run") {
      assert(agent === "claude" && command.account && !command.account.route);
      runAgent = relayImplementation(account, command.account.accountId);
    }
    if (command.type === "review") assert.equal(agent, "codex");
    return {
      runAgent,
      launch:
        agent === "codex"
          ? { command: probe, args: [], env }
          : {
              command: bwrap,
              args: [
                "--die-with-parent",
                "--unshare-pid",
                "--unshare-ipc",
                "--new-session",
                "--proc",
                "/proc",
                "--dev",
                "/dev",
                "--tmpfs",
                "/dev/shm",
                "--tmpfs",
                "/tmp",
                ...readOnly.flatMap((p) => ["--ro-bind", p, p]),
                ...["bin", "lib", "lib64"].flatMap((p) => ["--symlink", "usr/" + p, "/" + p]),
                "--bind",
                root,
                root,
                "--bind",
                account,
                account,
                "--",
                implement,
              ],
              env,
            },
      providerCli: () => review,
    };
  };
}

export function reviewReadFix(root: string) {
  const cwd = join(root, "review", "sessions");
  for (const file of new Bun.Glob("**/rollout*.jsonl").scanSync({ cwd })) {
    for (const line of readFileSync(join(cwd, file), "utf8").trim().split("\n")) {
      const { payload } = JSON.parse(line);
      if (payload?.type === "function_call_output" && payload.output?.includes("return a + b"))
        return true;
    }
  }
  return false;
}
