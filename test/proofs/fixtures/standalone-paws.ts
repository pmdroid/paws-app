import "../../linear-engine";
import { randomInt } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { JOB_KIND } from "../../../src/core";
import { startPaws } from "../../../src/index";
import { MINIMUM_RUNNER_VERSION } from "../../../src/runner-protocol";
import { chooseAgent } from "../../choose-fixture-agent";
import { migratedHome, withHomeStore } from "../../helpers";
import { localEnv, openLocalPaws } from "../../local-paws";
import { createRunnerCaFixture } from "../../local/runner-ca";
import { installPackagedPlugin } from "../../packaged-plugin";
import type { ProofContext } from "../harness";
import {
  startVmHost,
  type AgentPrograms,
  type AgentSteps,
  type PawsAddresses,
} from "./standalone-vms";

const PACKAGES = "https://get.paws.boo/apt/";

export const say = (text: string) => ({
  type: "update" as const,
  update: {
    sessionUpdate: "agent_message_chunk" as const,
    content: { type: "text" as const, text },
  },
});

/* Why: What a computer without GitHub or Linear still reaches: the agent's provider, which accepts
 * the sign-in, and the Paws package repository, which names the newest runner.
 */
export function reachable(url: URL): Response | null {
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

export function filesHolding(root: string, text: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => readFileSync(path).includes(text));
}

/* Why: Paws, its database and the VMs share one thread in a proof. A wait that asks all the time
 * holds up the work it waits for.
 */
const PAUSE_MS = 250;

export function waitCalmly(
  proof: Pick<ProofContext, "waitFor">,
  what: string,
  done: () => Promise<boolean>,
  timeoutMs = 120_000,
) {
  const look = async () => (await done()) || (await Bun.sleep(PAUSE_MS), false);
  return proof.waitFor(what, look, timeoutMs);
}

// Why: Waking the scheduler at every check keeps Paws so busy that the work itself has to wait.
export function spaced(act: () => Promise<unknown>) {
  let next = 0;
  return async () => {
    if (Date.now() < next) return;
    await act();
    next = Date.now() + 5_000;
  };
}

/* Why: Paws ships no coding agent, so its owner has installed Claude's package. */
export async function homeWithClaude(root: string): Promise<string> {
  const home = await migratedHome(join(root, "paws"));
  await withHomeStore(home, (db) => installPackagedPlugin(db, "claude"));
  return home;
}

export async function openPaws(
  env: Record<string, string>,
  options?: Parameters<typeof startPaws>[1],
) {
  const paws = await startPaws(env, options);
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
    look: (queue: string = JOB_KIND.schedulerTick) =>
      paws.store.run((q) =>
        q.exec(
          q.orm
            .update(q.t.job)
            .set({ runAt: Date.now() })
            .where(and(eq(q.t.job.queue, queue), eq(q.t.job.status, "pending"))),
        ),
      ),
  };
}

export function machineEnv(root: string, home: string, path: string) {
  // Invariant: Paws refuses a loopback enrollment address, and only this one needs no network.
  const enrollmentHost = "0.0.0.0";
  const ca = createRunnerCaFixture(join(root, "tls"), `DNS:localhost,IP:${enrollmentHost}`);
  const { keyPath, certPath } = ca.issue("server");
  const [runnerPort, enrollmentPort] = freePorts(2);
  return {
    ...localEnv(home),
    PATH: path,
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
}

// Why: The owner signs in one agent and adds the computer that runs the issue VMs.
export async function addVmHost(
  paws: Awaited<ReturnType<typeof openPaws>>,
  input: {
    root: string;
    signIn: string;
    limit: number;
    steps: AgentSteps;
    programs?: AgentPrograms;
    agents?: Parameters<typeof startVmHost>[0]["agents"];
    machines?: Parameters<typeof startVmHost>[0]["machines"];
  },
) {
  const { send, session, request } = paws;
  await chooseAgent(paws.paws.store, session.workspaceId, session.userId);
  const accounts = "/api/runners/agent-accounts";
  const account = await send(accounts, { agent: "claude", label: "Claude" });
  await send(`${accounts}/${account.id}/token`, { token: input.signIn }, "PUT");
  const offered = await send("/api/runners/enrollments", {
    name: "Home server",
    kind: "vm_host",
    vmHost: { vmVcpus: 2, vmMemoryGb: 4, vmDiskGb: 30 },
  });
  const host = await startVmHost({
    root: input.root,
    token: offered.token,
    paws: offered.config as PawsAddresses,
    steps: input.steps,
    programs: input.programs,
    agents: input.agents,
    machines: input.machines,
  });
  const listed = (await (await request("/api/runners")).json()) as {
    runners: { id: string; name: string }[];
  };
  const machine = listed.runners.find((runner) => runner.name === "Home server")!;
  await send(`/api/runners/${machine.id}/status`, { status: "active" });
  await send("/api/settings/issue-vm/grants", {
    memberUserId: session.userId,
    limit: input.limit,
    endsAt: Date.now() + 86_400_000,
  });
  return host;
}
