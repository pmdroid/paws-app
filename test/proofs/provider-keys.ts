import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getWorkItemSteps } from "../../src/db";
import { setupLink } from "../../src/onboarding";
import type { InferenceProvider } from "../../src/plugins";
import { readAgentList } from "../../src/runner-protocol";
import type { RunnerAgents } from "../../src/runner-runtime";
import { agentsYaml } from "../fixture-agents";
import { migratedHome, withHomeStore } from "../helpers";
import { installPackagedPlugin, storePlugin } from "../packaged-plugin";
import { ADMIN_TRAILER, gitForGitHub, gitHubOverFetch } from "./fixtures/github-over-fetch";
import {
  connectGitHub,
  openWithGitHub,
  PUBLIC,
  type OpenedWithGitHub,
} from "./fixtures/standalone-github";
import {
  filesHolding,
  machineEnv,
  reachable,
  spaced,
  waitCalmly,
} from "./fixtures/standalone-paws";
import { startVmHost, type AgentPrograms, type PawsAddresses } from "./fixtures/standalone-vms";
import type { Proof } from "./harness";

const AGENTS = ["opencode", "claude", "codex"] as const;
const MODEL = "example-large-2";
const REVIEW_MODEL = "claude-sonnet-5-6";
const KEYS = { example: "example-key-7f3a91", anthropic: "sk-ant-api03-fixture" };
const PRICES = ["https://models.dev", "https://openrouter.ai"];

const model: Awaited<ReturnType<InferenceProvider["models"]>>[number] = {
  id: MODEL,
  label: "Example Large 2",
  contextTokens: 128_000,
  tools: true,
  protocols: ["anthropic-messages", "openai-responses", "openai-chat"],
  price: { input: 1, output: 4 },
};
const address = "https://inference.example/v1";
/* Why: Paws keeps a plugin's code in its files, so the code holds no key as text. */
const CODE = `const digest = (text) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
export default () => ({
  label: "Example",
  key: { label: "Example API key", description: "Example bills what the work uses.",
    link: { label: "Get a key", url: "https://inference.example/keys" } },
  endpoints: ${JSON.stringify(Object.fromEntries(model.protocols.map((format) => [format, address])))},
  checkKey: async (key) => digest(key) === "${createHash("sha256").update(KEYS.example).digest("hex")}",
  models: async () => ${JSON.stringify([model])},
  definition: { kind: "inference-provider", name: "example", apiVersion: 1,
    implementationVersion: "1.0.0", needs: [] },
});`;
const MANIFEST = {
  ...{ format: 1, package: "@acme/paws-example", version: "1.0.0", id: "example" },
  ...{ kind: "inference-provider", label: "Example", apiVersion: 1, needs: [] },
  ...{ entry: "plugin.js", sha256: createHash("sha256").update(CODE).digest("hex") },
};

const file = (agent: string) =>
  agentsYaml({
    implementer: { agent, provider: "example", model: MODEL },
    reviewer: { agent: "claude", provider: "anthropic", model: REVIEW_MODEL },
  });

/* Why: The computer reports each agent's program as installed as soon as Paws asks for it. The programs are fakes, and so is the one that Claude's own review command starts.
 */
function agents(): RunnerAgents {
  let installed: ReturnType<RunnerAgents["installed"]> = [];
  return {
    installed: () => installed,
    apply(list) {
      if (list === undefined) return;
      installed = readAgentList(list).map((target) => ({
        ...{ agent: target.agent, version: target.version, status: "current" as const },
        target: target.id,
        ...("implementation" in target ? { implementation: target.implementation } : {}),
      }));
    },
  };
}

function programs(root: string): AgentPrograms {
  const review = join(root, "review");
  const answer = {
    ...{ type: "result", subtype: "success", session_id: "review", model: REVIEW_MODEL },
    structured_output: [],
  };
  writeFileSync(review, `#!/bin/sh\ncat <<'END'\n${JSON.stringify(answer)}\nEND\n`, {
    mode: 0o700,
  });
  return () => ({ providerCli: () => review });
}

async function addMachine({ send }: OpenedWithGitHub, root: string, memberUserId: string) {
  const offered = await send("/api/runners/enrollments", {
    ...{ name: "Home server", kind: "vm_host" },
    vmHost: { vmVcpus: 2, vmMemoryGb: 4, vmDiskGb: 30 },
  });
  const host = await startVmHost({
    ...{ root, token: offered.token, paws: offered.config as PawsAddresses, agents },
    models: [REVIEW_MODEL],
    openCode: true,
    programs: programs(root),
    steps(command) {
      if (command.type !== "run") return [];
      const { agent } = command.profile;
      const commit = `echo 12 > ${agent}.txt && git add -A && git commit -q -m 'Count widgets with ${agent}' -m '${ADMIN_TRAILER}'`;
      return [{ type: "terminal", command: "sh", args: ["-c", commit] }];
    },
  });
  const { runners } = await send("/api/runners");
  const machine = runners.find(({ name }: { name: string }) => name === "Home server");
  await send(`/api/runners/${machine.id}/status`, { status: "active" });
  const endsAt = Date.now() + 86_400_000;
  await send("/api/settings/issue-vm/grants", { memberUserId, limit: 3, endsAt });
  return host;
}

export default {
  covers: [
    "packages/plugin-{anthropic,claude,codex,opencode}/src/**",
    "src/account-management/**",
    "src/plugins/**",
    "src/runner-worker/**",
    "test/proofs/fixtures/standalone-github.ts",
    "test/proofs/fixtures/standalone-vms.ts",
  ],
  summary:
    "A member saves one key for a made-up provider and one for Anthropic. Claude, Codex and OpenCode each implement an issue with the made-up provider that paws.yaml names, Claude reviews each with Anthropic's own key, and GitHub merges three pull requests",
  files: {
    ".agents/paws.yaml": file(AGENTS[0]),
    ".agents/skills/acme-review/SKILL.md":
      "---\nname: acme-review\ndescription: Acme review\n---\nReview the change.",
  },
  policy: `specVersion: "0.1"
retry:
  maxFailedAttemptsPerItem: 3
  scope: task
items:
  - id: review
    kind: review
    gate: beforePR
    skill: .agents/skills/acme-review/SKILL.md
    failOn: P1
    independence:
      differentSession: true
      differentModel: true
`,
  agent: () => [],
  async run(proof) {
    const root = join(process.env.PAWS_VERIFY_ROOT!, "provider-keys");
    mkdirSync(root, { mode: 0o700 });
    const github = gitHubOverFetch(proof, root);
    const refused: string[] = [];
    const realGit = gitForGitHub(root, proof.origin);
    const native = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (["127.0.0.1", "localhost", "0.0.0.0"].includes(url.hostname))
          return await native(input, init);
        const answer = reachable(url) ?? (await github.answer(url, init));
        if (answer) return answer;
        refused.push(url.origin);
        throw new Error(`Refused ${url.origin}`);
      },
      { preconnect: native.preconnect },
    );
    const closers: (() => Promise<unknown>)[] = [];
    try {
      const home = await migratedHome(join(root, "paws"));
      await withHomeStore(home, async (db) => {
        for (const name of ["github", "anthropic", ...AGENTS])
          await installPackagedPlugin(db, name);
        await storePlugin(db, MANIFEST, new TextEncoder().encode(CODE));
      });
      const paws = await openWithGitHub({
        ...machineEnv(root, home, process.env.PATH!),
        PAWS_SIGN_IN: "github",
        PAWS_PUBLIC_DASHBOARD: "1",
        PAWS_PUBLIC_TLS: "proxy",
        PAWS_PUBLIC_URL: PUBLIC,
      });
      closers.push(paws.stop);
      const link = new URL(setupLink(join(home, "secrets"), PUBLIC));
      const admin = await paws.signIn(link.pathname + link.search, github.fields);
      await connectGitHub(paws, admin.workspaceId);

      const keys = "/api/runners/agent-accounts/provider-keys";
      const wrong = await paws.ask(`${keys}/example`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: "wrong-key-1c44d0" }),
      });
      const wrongText = await wrong.text();
      proof.expect(
        "a key that the provider refuses isn't saved, and the answer doesn't repeat it",
        !wrong.ok && !wrongText.includes("wrong-key-1c44d0"),
        { status: wrong.status, wrongText },
      );
      const answers = [];
      for (const [name, key] of Object.entries(KEYS))
        answers.push(JSON.stringify(await paws.send(`${keys}/${name}`, { key }, "PUT")));
      proof.expect(
        "each key is saved once, and no answer repeats one",
        answers.every((text) => Object.values(KEYS).every((key) => !text.includes(key))),
        answers,
      );

      const host = await addMachine(paws, root, admin.userId);
      closers.unshift(host.stop);
      const look = spaced(paws.look);
      for (const agent of AGENTS) {
        if (agent !== AGENTS[0])
          await proof.pushToMain(".agents/paws.yaml", file(agent), `Implement with ${agent}`);
        const { itemId } = await paws.send("/api/work", {
          ...{ clientToken: agent, title: `Count widgets with ${agent}`, acceptanceCriteria: "" },
          ...{ brief: `Write the count to ${agent}.txt.`, repository: "acme/widgets" },
        });
        const itemOf = async () => (await paws.store.run((q) => getWorkItemSteps(q, itemId)))!;
        await waitCalmly(
          proof,
          `${agent}'s work ends`,
          async () => {
            await look();
            return ["merged", "failed", "manual", "cancelled"].includes((await itemOf()).state);
          },
          240_000,
        );
        const { state } = await itemOf();
        proof.expect(`${agent}'s work is merged`, state === "merged", {
          state,
          failures: host.failures,
        });
        if (state !== "merged") return;
      }

      const commands = host.ran.flatMap(({ command }) =>
        command.type === "run" || command.type === "review"
          ? [
              {
                ...{ type: command.type, agent: command.profile.agent },
                ...{ model: command.profile.model, provider: command.account?.route?.provider },
              },
            ]
          : [],
      );
      const ran = (type: string) => commands.filter((command) => command.type === type);
      proof.expect(
        "each agent implemented through the made-up provider and with its model",
        Bun.deepEquals(
          [...new Set(ran("run").map((command) => JSON.stringify(command)))],
          AGENTS.map((agent) =>
            JSON.stringify({ type: "run", agent, model: MODEL, provider: "example" }),
          ),
        ),
        commands,
      );
      proof.expect(
        "Claude reviewed all three with its own maker's key, without a route",
        ran("review").length === 3 &&
          ran("review").every(
            ({ agent, model: used, provider }) =>
              agent === "claude" && used === REVIEW_MODEL && provider === undefined,
          ),
        commands,
      );
      const files = await proof.originMainFiles();
      proof.expect(
        "GitHub merged three pull requests with each agent's file",
        proof.github.opened.length === 3 &&
          proof.github.merged.size === 3 &&
          AGENTS.every((agent) => files.includes(`${agent}.txt`)),
        { opened: proof.github.opened, merged: [...proof.github.merged] },
      );
      const held = Object.values(KEYS).flatMap((key) => filesHolding(root, key));
      proof.expect("no file of Paws or its computers holds a key as text", held.length === 0, held);
      proof.expect("GitHub got no call it doesn't know", github.unknown.length === 0, [
        ...new Set(github.unknown),
      ]);
      proof.expect("no part of the computer failed", host.failures.length === 0, host.failures);
      proof.expect(
        "nothing else outside this computer was asked for, except prices",
        refused.every((url) => PRICES.includes(url)),
        [...new Set(refused)],
      );
    } finally {
      try {
        for (const close of closers) await close();
      } finally {
        globalThis.fetch = native;
        realGit();
        await github.stop();
      }
    }
  },
} satisfies Proof;
