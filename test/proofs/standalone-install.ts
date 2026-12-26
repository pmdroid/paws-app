import { chooseAgent } from "../choose-fixture-agent";
import { randomInt } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { JOB_KIND } from "../../src/core";
import { getWorkItemSteps, sessionActivitySteps } from "../../src/db";
import { startPaws } from "../../src/index";
import { MINIMUM_RUNNER_VERSION } from "../../src/runner-protocol";
import { listWorkItemFiles, WORK_FILES_API_PATH } from "../../src/work-files";
import { migratedHome } from "../helpers";
import { localEnv, openLocalPaws } from "../local-paws";
import { createRunnerCaFixture } from "../local/runner-ca";
import { refuseNetwork } from "./fixtures/refused-network";
import { startVmHost, type PawsAddresses } from "./fixtures/standalone-vms";
import type { Proof } from "./harness";

const CSV = "shelf,widgets\r\nA,12\r\nÜbergröße,0\r\n";
const SIGN_IN = "sk-ant-oat01-standalone-install-sign-in";
const ANSWER = "Two shelves are empty.";
const PLAN = "First count the shelves, then write the totals down.";
const DELIVERED = "The shelf counts are in the file.";
const MODES = ["answer", "plan", "artifact"] as const;
const SETTLED = ["completed", "failed", "manual", "cancelled", "awaiting_input"];
const PACKAGES = "https://get.paws.boo/apt/";

const say = (text: string) => ({
  type: "update" as const,
  update: {
    sessionUpdate: "agent_message_chunk" as const,
    content: { type: "text" as const, text },
  },
});

const agentSteps = {
  answer: [say(ANSWER)],
  plan: [say(PLAN)],
  artifact: [
    { type: "fs_write" as const, path: "shelves.csv", content: CSV },
    { type: "publish_artifact" as const, path: "shelves.csv" },
    say(DELIVERED),
  ],
};

/* Why: What a computer without GitHub or Linear still reaches: the agent's provider, which accepts
 * the sign-in, and the Paws package repository, which names the newest runner.
 */
function reachable(url: URL): Response | null {
  if (url.href === "https://api.anthropic.com/v1/models") return Response.json({ data: [] });
  if (url.href.startsWith(PACKAGES))
    return new Response(`Package: paws-runner\nVersion: ${MINIMUM_RUNNER_VERSION.join(".")}\n`);
  return null;
}

/* Why: Paws takes these ports later, and again after its restart. Linux gives out ports from 32768 up
 * to everything that asks for any port, so one from there can be gone by then.
 */
function freePorts(count: number): number[] {
  const ports = new Set<number>();
  while (ports.size < count) {
    const port = randomInt(20_000, 32_768);
    try {
      void Bun.serve({ hostname: "0.0.0.0", port, fetch: () => new Response() }).stop(true);
      ports.add(port);
    } catch (error) {
      if ((error as { code?: string }).code !== "EADDRINUSE") throw error;
    }
  }
  return [...ports];
}

function filesHolding(root: string, text: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => readFileSync(path).includes(text));
}

async function openPaws(env: Record<string, string>) {
  const paws = await startPaws(env);
  const { request, session } = await openLocalPaws(paws.server);
  return {
    paws,
    session,
    request,
    async send(path: string, body: unknown, method = "POST") {
      const answer = await request(path, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const text = await answer.text();
      if (!answer.ok) throw new Error(`${method} ${path}: ${answer.status} ${text}`);
      return JSON.parse(text);
    },
    // Why: The scheduler looks every 30 seconds. The proof has it look now instead of waiting.
    look: () =>
      paws.store.run((q) =>
        q.exec(
          q.orm
            .update(q.t.job)
            .set({ runAt: Date.now() })
            .where(and(eq(q.t.job.queue, JOB_KIND.schedulerTick), eq(q.t.job.status, "pending"))),
        ),
      ),
  };
}

export default {
  covers: [
    "src/issue-vm/**",
    "src/runner-placement/**",
    "src/runner-daemon/**",
    "src/runner-coordinator/enrollment-listener.ts",
    "src/provisioning/release.ts",
    "src/work-start/**",
    "src/work-files/**",
    "test/proofs/fixtures/refused-network.ts",
    "test/proofs/fixtures/standalone-vms.ts",
  ],
  summary:
    "On an empty database, with every address outside this computer refused, a local Paws opens with no account. Its owner signs in one agent, adds a VM host and asks for an answer, a plan and a CSV file. Each is done in its own VM, and the file downloads byte for byte, also after a restart. Nothing calls GitHub or Linear, the transcripts stay on this computer, and no stored file holds the agent's sign-in.",
  agent: () => [],
  async run(proof) {
    const root = join(process.env.PAWS_VERIFY_ROOT!, "standalone");
    mkdirSync(root, { mode: 0o700 });
    const network = refuseNetwork(root, reachable);
    const closers: (() => Promise<unknown>)[] = [];
    try {
      // Invariant: Paws refuses a loopback enrollment address, and only this one needs no network.
      const enrollmentHost = "0.0.0.0";
      const ca = createRunnerCaFixture(join(root, "tls"), `DNS:localhost,IP:${enrollmentHost}`);
      const { keyPath, certPath } = ca.issue("server");
      const [runnerPort, enrollmentPort] = freePorts(2);
      const home = await migratedHome(join(root, "paws"));
      const env = {
        ...localEnv(home),
        PATH: network.path,
        PAWS_EXECUTION: "remote",
        PAWS_RUNNER_HOST: "127.0.0.1",
        PAWS_RUNNER_PORT: String(runnerPort),
        PAWS_RUNNER_URL: `https://localhost:${runnerPort}`,
        PAWS_RUNNER_TLS_KEY_PATH: keyPath,
        PAWS_RUNNER_TLS_CERT_PATH: certPath,
        PAWS_RUNNER_CA_PATH: ca.caPath,
        PAWS_RUNNER_ENROLLMENT_HOST: enrollmentHost,
        PAWS_RUNNER_ENROLLMENT_PORT: String(enrollmentPort),
        PAWS_RUNNER_ENROLLMENT_URL: `https://${enrollmentHost}:${enrollmentPort}`,
      };

      const first = await openPaws(env);
      closers.push(first.paws.stop);
      const { send, session } = first;
      proof.expect(
        "the dashboard opens for its owner with no account to sign in to",
        session.mode === "local" && session.signIn === null && session.role === "admin",
        { mode: session.mode, signIn: session.signIn, role: session.role },
      );

      await chooseAgent(first.paws.store, session.workspaceId, session.userId);
      const accounts = "/api/runners/agent-accounts";
      const account = await send(accounts, { agent: "claude", label: "Claude" });
      await send(`${accounts}/${account.id}/token`, { token: SIGN_IN }, "PUT");
      const offered = await send("/api/runners/enrollments", {
        name: "Home server",
        kind: "vm_host",
        vmHost: { vmVcpus: 2, vmMemoryGb: 4, vmDiskGb: 30 },
      });
      const host = await startVmHost({
        root,
        token: offered.token,
        paws: offered.config as PawsAddresses,
        steps: (command) => (command.type === "task" ? agentSteps[command.purpose] : []),
      });
      closers.unshift(host.stop);
      const listed = (await (await first.request("/api/runners")).json()) as {
        runners: { id: string; name: string }[];
      };
      const machine = listed.runners.find((runner) => runner.name === "Home server")!;
      await send(`/api/runners/${machine.id}/status`, { status: "active" });
      await send("/api/settings/issue-vm/grants", {
        memberUserId: session.userId,
        limit: MODES.length,
        endsAt: Date.now() + 86_400_000,
      });

      const work = {} as Record<(typeof MODES)[number], string>;
      for (const mode of MODES)
        work[mode] = (
          await send("/api/work", {
            clientToken: mode,
            title: `Shelf counts as ${mode}`,
            brief: "Use the shelf counts.",
            acceptanceCriteria: "",
            repository: null,
            mode,
          })
        ).itemId;
      const read = (itemId: string) => first.paws.store.run((q) => getWorkItemSteps(q, itemId));
      const states = async () =>
        Object.fromEntries(
          await Promise.all(MODES.map(async (mode) => [mode, (await read(work[mode]))?.state])),
        );
      await proof.waitFor(
        "the three pieces of work settle",
        async () => {
          await first.look();
          return Object.values(await states()).every((state) => SETTLED.includes(String(state)));
        },
        120_000,
      );
      const ended = await states();
      proof.expect(
        "the question, the plan and the file are done",
        MODES.every((mode) => ended[mode] === "completed"),
        { ended, failures: host.failures },
      );
      const tasks = host.ran.flatMap(({ vm, command }) =>
        command.type === "task" ? [{ vm, runId: command.runId, itemId: command.itemId }] : [],
      );
      proof.expect(
        "each piece of work ran once, in a VM of its own",
        tasks.length === MODES.length && new Set(tasks.map(({ vm }) => vm)).size === MODES.length,
        tasks,
      );
      const posts = async (mode: (typeof MODES)[number]) =>
        first.paws.store.run((q) =>
          sessionActivitySteps(q, { itemId: work[mode], sessionIds: [] }),
        );
      const response = async (mode: (typeof MODES)[number]) =>
        (await posts(mode)).find(({ kind }) => kind === "response")?.body ?? "";
      const said = (await Promise.all(MODES.map(response))).join("\n\n");
      proof.expect(
        "the session shows the answer, the plan and the file's message",
        [ANSWER, PLAN, DELIVERED].every((text) => said.includes(text)),
        said,
      );

      const files = await listWorkItemFiles(first.paws.store, work.artifact, "output");
      const download = async (paws: typeof first) => {
        const answer = await paws.request(`${WORK_FILES_API_PATH}/${files[0]?.id}`);
        return { status: answer.status, body: await answer.text() };
      };
      const before = await download(first);
      proof.expect(
        "the CSV file downloads byte for byte",
        files.length === 1 && before.status === 200 && before.body === CSV,
        { files: files.length, ...before },
      );

      const stored = readdirSync(join(home, "runner-transcripts"));
      const shown = await Promise.all(
        tasks.map(async ({ runId }) =>
          (await first.request(`/api/runs/transcript?run=${runId}`)).text(),
        ),
      );
      proof.expect(
        "the transcripts are stored on this computer and open from there",
        // Why: A long turn uploads its transcript in more than one chunk, each a file of its own.
        stored.length >= MODES.length &&
          [ANSWER, PLAN, DELIVERED].every((text) => shown.some((log) => log.includes(text))),
        { stored, shown },
      );

      for (const close of closers.splice(0)) await close();
      const second = await openPaws(env);
      closers.push(second.paws.stop);
      const after = await download(second);
      proof.expect(
        "the same file opens after a restart",
        after.status === 200 && after.body === CSV,
        after,
      );
      const leaked = filesHolding(root, SIGN_IN);
      proof.expect("no stored file holds the agent's sign-in", leaked.length === 0, leaked);
      network.expectNoCodeHostOrTracker(proof);
    } finally {
      for (const close of closers) await close();
      network.restore();
    }
  },
} satisfies Proof;
