import "../linear-engine";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { JOB_KIND } from "../../src/core";
import {
  getWorkItemSteps,
  listOpenQuestions,
  listWorkItems,
  standaloneTeamId,
  type Q,
} from "../../src/db";
import { startPaws } from "../../src/index";
import { ISSUE_VM_SWEEP_JOB } from "../../src/issue-vm";
import { setupLink } from "../../src/onboarding";
import { WORKSPACE_COOKIE } from "../../src/workspace";
import { openRunnerAgents } from "../../src/runner-runtime";
import { installPackage, packaged } from "../agent-package";
import { agentsYaml, writeInstallationAgents } from "../fixture-agents";
import { migratedHome, withHomeStore } from "../helpers";
import { installPackagedPlugin } from "../packaged-plugin";
import { runPluginCli } from "../../src/plugin-packages";
import { ADMIN_TRAILER, gitForGitHub, gitHubOverFetch } from "./fixtures/github-over-fetch";
import { machineEnv, reachable, spaced, waitCalmly } from "./fixtures/standalone-paws";
import { startVmHost, type PawsAddresses } from "./fixtures/standalone-vms";
import type { Proof } from "./harness";

const PUBLIC = "https://paws.example";
const PRICES = ["https://models.dev", "https://openrouter.ai"];
const PACKAGE = { package: "@acme/paws-sample-agent", version: "0.2.0" };
const GITHUB = "@pmdroid/paws-plugin-github";
const COUNT = `echo 12 > widgets.txt && git add -A && git commit -q -m 'Count widgets per shelf' -m '${ADMIN_TRAILER}'`;
const { implementation: _package, ...PROGRAM } = packaged("sample-agent");
const CODE = `
import { createFakeAgentProvider } from "${import.meta.resolve("../../src/plugins")}";
const agent = createFakeAgentProvider("sample-agent", "plugin");
export default () => ({
  ...agent,
  restoresSessions: false,
  program: ${JSON.stringify(PROGRAM)},
  definition: {
    ...agent.definition,
    settings: { schemaVersion: 1, scope: "workspace", schema: { type: "object", properties: {} } },
  },
});`;

function packed() {
  const manifest = {
    ...{ format: 1, ...PACKAGE, id: "sample-agent", kind: "agent-provider" },
    ...{ label: "Sample agent", apiVersion: 1, needs: [], entry: "plugin.js" },
    sha256: createHash("sha256").update(CODE).digest("hex"),
  };
  const files = {
    "package/package.json": JSON.stringify({ name: PACKAGE.package, version: PACKAGE.version }),
    "package/paws-plugin.json": JSON.stringify(manifest),
    "package/plugin.js": CODE,
  };
  return new Bun.Archive(files, { compress: "gzip" }).bytes();
}

// Why: An archive holds the time it was made, so each one has its own checksum.
const ARCHIVE = await packed();

function npm(url: URL): Response | null {
  if (url.origin !== "https://registry.npmjs.org") return null;
  if (decodeURIComponent(url.pathname) === `/${PACKAGE.package}`)
    return Response.json({
      name: PACKAGE.package,
      time: { [PACKAGE.version]: "2026-11-01T00:00:00Z" },
      versions: {
        [PACKAGE.version]: {
          dist: { integrity: `sha512-${createHash("sha512").update(ARCHIVE).digest("base64")}` },
        },
      },
    });
  return url.pathname === `/${PACKAGE.package}/-/paws-sample-agent-${PACKAGE.version}.tgz`
    ? new Response(ARCHIVE)
    : new Response(null, { status: 404 });
}

const pending = ({ t }: Q, queue: string) =>
  and(eq(t.job.queue, queue), eq(t.job.status, "pending"));

async function open(env: Record<string, string>) {
  const paws = await startPaws(env);
  let cookie = "";
  let csrf = "";
  const ask = (path: string, init: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${paws.server.port}${path}`, {
      redirect: "manual",
      ...init,
      headers: {
        ...{ host: new URL(PUBLIC).host, origin: PUBLIC, "x-paws-csrf": csrf, cookie },
        ...(init.headers as Record<string, string>),
      },
    });
  const session = async () => {
    const found = (await (await ask("/api/auth/session")).json()) as Record<string, string>;
    csrf = found["csrfToken"] ?? "";
    return { workspaceId: found["workspaceId"]!, userId: found["userId"]! };
  };
  return {
    ...paws,
    ask,
    session,
    async signIn(path: string, fields?: Record<string, string>) {
      const begun = fields
        ? await ask("/setup", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              ...fields,
              token: new URL(path, PUBLIC).searchParams.get("token")!,
            }).toString(),
          })
        : await ask(path);
      const state = new URL(begun.headers.get("location")!).searchParams.get("state");
      cookie = begun.headers.get("set-cookie")!.split(";")[0]!;
      const done = await ask(`/auth/github/callback?state=${state}&code=fixture`);
      cookie = done.headers
        .getSetCookie()
        .find((value) => value.startsWith(`${WORKSPACE_COOKIE}=`))!
        .split(";")[0]!;
      return await session();
    },
    async send(path: string, body?: unknown, method = body === undefined ? "GET" : "POST") {
      const answer = await ask(path, {
        method,
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await answer.text();
      assert(answer.ok, `${method} ${path}: ${answer.status} ${text}`);
      return JSON.parse(text);
    },
    // Why: The scheduler looks every 30 seconds. The proof has it look now instead of waiting.
    async look() {
      for (const queue of [JOB_KIND.schedulerTick, ISSUE_VM_SWEEP_JOB, "runner.models.refresh"])
        await paws.store.run((q) =>
          q.exec(q.orm.update(q.t.job).set({ runAt: Date.now() }).where(pending(q, queue))),
        );
    },
  };
}
type Opened = Awaited<ReturnType<typeof open>>;

async function connectGitHub({ ask, send }: Opened, workspaceId: string) {
  const setup = "/api/workspaces/github-setup";
  const { authorizationUrl } = await send(setup, {});
  const state = new URL(authorizationUrl).searchParams.get("state");
  const back = await ask(`/auth/github-app/callback?state=${state}&code=fixture`);
  assert.equal(back.status, 303, await back.text());
  const { setupId, installationId, repositories } = await send(setup);
  const mappings = repositories.map(({ repository }: { repository: string }) => ({
    ...{ repository, teamId: standaloneTeamId(workspaceId) },
  }));
  await send(setup, { setupId, installationId, mappings }, "PUT");
}

// Why: The computer's own installer runs as root on a real VM. Here it only writes what that one leaves behind.
function installer(root: string) {
  mkdirSync(join(root, "opt/agents"), { recursive: true });
  const agents = openRunnerAgents({
    ...{ base: join(root, "opt"), requests: join(root, "requests.json") },
    status: join(root, "status.json"),
  });
  const done = new Set<string>();
  return {
    ...agents,
    apply(targets: Parameters<typeof agents.apply>[0]) {
      agents.apply(targets);
      for (const target of targets as ReturnType<typeof packaged>[]) {
        if (target.agent !== "sample-agent" || done.has(target.id)) continue;
        done.add(target.id);
        installPackage(root, target);
      }
    },
  };
}

const AGENTS = {
  implementer: { agent: "sample-agent", model: null },
  reviewer: { agent: "claude", model: "claude-sonnet-5-6" },
};

type Closers = (() => Promise<unknown>)[];
async function addMachine({ send }: Opened, root: string, memberUserId: string, closers: Closers) {
  const accounts = "/api/runners/agent-accounts";
  const account = await send(accounts, { agent: "sample-agent", label: "Sample" });
  await send(`${accounts}/${account.id}/token`, { token: "sample" }, "PUT");
  // Why: Paws wants a signed-in reviewer before any code work, also where no review is asked.
  const reviewer = await send(accounts, { agent: "claude", label: "Reviewer" });
  await send(`${accounts}/${reviewer.id}/token`, { token: "sk-ant-oat01-fixture" }, "PUT");
  const offered = await send("/api/runners/enrollments", {
    ...{ name: "Home server", kind: "vm_host" },
    vmHost: { vmVcpus: 2, vmMemoryGb: 4, vmDiskGb: 30 },
  });
  const host = await startVmHost({
    ...{ root, token: offered.token, paws: offered.config as PawsAddresses, agents: installer },
    steps: (command) =>
      command.type === "run" ? [{ type: "terminal", command: "sh", args: ["-c", COUNT] }] : [],
  });
  closers.unshift(host.stop);
  const { runners } = await send("/api/runners");
  const machine = runners.find(({ name }: { name: string }) => name === "Home server");
  await send(`/api/runners/${machine.id}/status`, { status: "active" });
  const endsAt = Date.now() + 86_400_000;
  await send("/api/settings/issue-vm/grants", { memberUserId, limit: 1, endsAt });
  return host;
}

export default {
  covers: [
    "packages/plugin-claude/src/**",
    "packages/plugin-codex/src/**",
    "packages/plugin-github/src/**",
    "packages/plugin-opencode/src/**",
    "src/plugin-packages/**",
    "src/plugins/**",
    "src/loop/workspace-agent.ts",
    "test/proofs/fixtures/github-over-fetch.ts",
    "test/proofs/fixtures/standalone-vms.ts",
  ],
  summary:
    "Paws starts with no plugin. Its first admin signs in with GitHub. With the GitHub plugin installed and Paws restarted, the admin connects a repository and saves work, which waits. The admin installs an agent's package and restarts Paws, and that agent's work on the same item is merged",
  // Why: The proof's fake model provider signs in only Claude and the sample agent.
  files: { ".agents/paws.yaml": agentsYaml(AGENTS) },
  agent: () => [],
  async run(proof) {
    const root = join(process.env.PAWS_VERIFY_ROOT!, "standalone");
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
        const answer = reachable(url) ?? npm(url) ?? (await github.answer(url, init));
        if (answer) return answer;
        refused.push(url.origin);
        throw new Error(`Refused ${url.origin}`);
      },
      { preconnect: native.preconnect },
    );
    const closers: Closers = [];
    try {
      const home = await migratedHome(join(root, "paws"));
      writeInstallationAgents(home, AGENTS);
      const env: Record<string, string> = {
        ...machineEnv(root, home, process.env.PATH!),
        PAWS_SIGN_IN: "github",
        PAWS_PUBLIC_DASHBOARD: "1",
        PAWS_PUBLIC_TLS: "proxy",
        PAWS_PUBLIC_URL: PUBLIC,
      };
      const setupOf = async (paws: Opened) => (await paws.send("/api/setup")).plugins?.agent;

      const empty = await open(env);
      closers.push(empty.stop);
      const link = new URL(setupLink(join(home, "secrets"), PUBLIC));
      const admin = await empty.signIn(link.pathname + link.search, github.fields);
      const entered = await empty.send("/api/auth/session");
      const { codeHost } = (await empty.send("/api/setup")).plugins;
      const listed = (await empty.send("/api/settings/plugin-packages")).available;
      const offered = listed.some(({ package: name }: { package: string }) => name === GITHUB);
      const connecting = await empty.ask("/api/workspaces/github-setup", { method: "POST" });
      proof.expect(
        "the first admin of an empty Paws gets in and is asked to install the GitHub plugin",
        entered.setup.complete && codeHost === "missing" && offered && !connecting.ok,
        { setup: entered.setup, codeHost, offered, connecting: connecting.status },
      );
      await empty.stop();
      closers.shift();
      const said: string[] = [];
      const say = (line: string) => void said.push(line);
      const added = await withHomeStore(home, (store) =>
        runPluginCli(
          ["install", join(import.meta.dir, "../../packages/plugin-github")],
          say,
          say,
          async () => ({
            store,
            close: async () => {},
          }),
        ),
      );
      proof.expect("paws plugin install takes the GitHub plugin", added === 0, said);

      const first = await open(env);
      closers.push(first.stop);
      await first.signIn("/auth/github");
      await connectGitHub(first, admin.workspaceId);
      const { itemId } = await first.send("/api/work", {
        ...{ clientToken: "first", title: "Count widgets per shelf", acceptanceCriteria: "" },
        brief: "Write the shelf count to widgets.txt.",
        ...{ repository: "acme/widgets", mode: "code" },
      });
      const itemOf = async (paws: Opened) =>
        (await paws.store.run((q) => getWorkItemSteps(q, itemId)))!;
      const askedOf = async (paws: Opened) =>
        (await listOpenQuestions(paws.store)).find((asks) => asks.itemId === itemId);
      const lookFirst = spaced(first.look);
      await waitCalmly(proof, "Paws asks about the missing agent", async () => {
        await lookFirst();
        return (await askedOf(first)) !== undefined;
      });
      const { state: saved, currentRunId } = await itemOf(first);
      const asked = await askedOf(first);
      const before = {
        setup: await setupOf(first),
        asks: asked?.body.includes(
          "names sample-agent as the implementer, and that agent isn't installed",
        ),
        saved,
        currentRunId,
      };
      proof.expect(
        "work saved in a Paws without an agent waits and names the missing one",
        Bun.deepEquals(before, {
          ...{ setup: "missing", asks: true, saved: "queued", currentRunId: null },
        }),
        before,
      );

      await first.send("/api/settings/plugin-packages", PACKAGE);
      const installed = await setupOf(first);
      proof.expect("the installed package waits for a restart", installed === "restart", installed);
      await first.stop();
      closers.shift();

      // Why: The reviewer is another agent, and its plugin is a package too.
      await withHomeStore(home, (db) => installPackagedPlugin(db, "claude"));

      const again = await open(env);
      closers.push(again.stop);
      await again.signIn("/auth/github");
      const ready = await setupOf(again);
      proof.expect("after the restart Paws has its agent", ready === "ready", ready);
      const host = await addMachine(again, root, admin.userId, closers);
      const look = spaced(again.look);
      await waitCalmly(
        proof,
        "the work is merged",
        async () => {
          await look();
          return ["merged", "failed", "manual", "cancelled"].includes((await itemOf(again)).state);
        },
        150_000,
      );
      const { state } = await itemOf(again);
      const items = (await listWorkItems(again.store)).length;
      proof.expect(
        "the saved work is merged, and no other work was made",
        state === "merged" && items === 1,
        { state, items },
      );
      const commands = host.ran.flatMap(({ command }) =>
        "profile" in command ? [{ type: command.type, agent: command.profile.agent }] : [],
      );
      proof.expect(
        "only the installed agent performed work",
        commands.some(({ type }) => type === "run") &&
          commands.every(
            ({ type, agent }) =>
              agent === "sample-agent" || (type === "probe" && agent === "claude"),
          ),
        commands,
      );
      proof.expect(
        "GitHub merged one pull request with the agent's file",
        proof.github.opened.length === 1 &&
          proof.github.merged.size === 1 &&
          (await proof.originMainFiles()).includes("widgets.txt"),
        { opened: proof.github.opened, merged: [...proof.github.merged] },
      );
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
