import { journalCaught } from "../journal";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { z } from "zod";
import {
  readAgentList,
  RunnerPluginAgentTargetSchema,
  type RunnerInstalledAgent,
  type RunnerPluginAgentTarget,
} from "../runner-protocol";

export const RUNNER_AGENTS_BASE = "/opt/paws-runner";
export const RUNNER_AGENT_REQUESTS = "/var/lib/paws-runner/agent-requests.json";
export const RUNNER_AGENT_STATUS = "/var/lib/paws-runner-agents/status.json";

const StatusSchema = z.object({
  format: z.literal(1),
  // Why: Set when the installer refused the whole list.
  error: z.string().optional(),
  agents: z.record(
    z.string(),
    z.object({
      id: z.string(),
      status: z.enum(["installing", "installed", "failed"]),
      error: z.string().optional(),
      // Invariant: The same list would fail the same way, so nothing asks for it again.
      final: z.boolean().optional(),
      start: z
        .object({ program: z.string().length(64), review: z.string().length(64).optional() })
        .optional(),
    }),
  ),
});
type InstallStatus = z.infer<typeof StatusSchema>;
export type AgentHost = { base?: string; status?: string };

const checksums = new Map<string, { file: string; sha256: string | null }>();

function startChecksum(root: string, link: string): string | null {
  const path = realpathSync(join(root, link));
  if (!path.startsWith(realpathSync(root) + sep)) return null;
  const info = statSync(path, { bigint: true });
  if (!info.isFile()) return null;
  // Why: Native programs are over 100 MB, so an unchanged file is read once per process.
  const file = [info.dev, info.ino, info.size, info.mode, info.mtimeNs, info.ctimeNs].join(":");
  const known = checksums.get(path);
  if (known?.file === file) return known.sha256;
  const digest = createHash("sha256");
  const chunk = Buffer.alloc(1_048_576);
  let script: boolean | undefined;
  const handle = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    for (let read = readSync(handle, chunk); read > 0; read = readSync(handle, chunk)) {
      script ??= chunk.subarray(0, 2).toString("latin1") === "#!";
      digest.update(chunk.subarray(0, read));
    }
  } finally {
    closeSync(handle);
  }
  const sha256 = script || (info.mode & 0o111n) !== 0n ? digest.digest("hex") : null;
  if (checksums.size >= 64) checksums.clear();
  checksums.set(path, { file, sha256 });
  return sha256;
}

/* Invariant: What this runner starts for an agent: the declaration that root installed with it, or null while its files are missing or changed. A job never supplies any of it. */
export function installedAgent(
  agent: string,
  host: AgentHost = {},
): RunnerPluginAgentTarget | null {
  const base = host.base ?? RUNNER_AGENTS_BASE;
  try {
    const status = readFileSync(host.status ?? RUNNER_AGENT_STATUS, "utf8");
    const receipt = StatusSchema.parse(JSON.parse(status)).agents[agent];
    if (receipt?.status !== "installed" || !receipt.start) return null;
    const root = join(base, "plugin-agents", agent);
    const declared = RunnerPluginAgentTargetSchema.parse(
      JSON.parse(readFileSync(join(root, ".paws-agent.json"), "utf8")),
    );
    if (declared.agent !== agent || declared.id !== receipt.id) return null;
    accessSync(join(base, "plugin-bin", agent), constants.X_OK);
    if (startChecksum(root, ".paws-program") !== receipt.start.program) return null;
    if (!declared.review) return declared;
    accessSync(join(base, "plugin-review-bin", agent), constants.X_OK);
    return startChecksum(root, ".paws-review") === receipt.start.review ? declared : null;
  } catch (error) {
    journalCaught(error, "agents.installedAgent", null, "a missing program is not ready");
    return null;
  }
}

const RETRY_EVERY_MS = 2 * 60_000;

export function openRunnerAgents(
  options: AgentHost & {
    requests?: string;
    onError?: (error: Error) => void;
    now?: () => number;
  } = {},
) {
  const host = { base: options.base, status: options.status };
  const requests = options.requests ?? RUNNER_AGENT_REQUESTS;
  const now = options.now ?? Date.now;
  let list: { text: string; agents: RunnerPluginAgentTarget[] } | null = null;
  let writtenAt: number | null = null;

  /* Invariant: Paws sends the list only while it makes the VM, so after a restart it comes from the file. */
  function wanted() {
    if (list) return list;
    try {
      const text = readFileSync(requests, "utf8");
      list = { text, agents: readAgentList(text) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        journalCaught(error, "agents.wanted", null, "Paws sends the list again");
        options.onError?.(new Error("The runner's list of agents is unreadable."));
      }
    }
    return list;
  }
  function readStatus(): InstallStatus {
    try {
      return StatusSchema.parse(
        JSON.parse(readFileSync(options.status ?? RUNNER_AGENT_STATUS, "utf8")),
      );
    } catch (error) {
      journalCaught(error, "agents.readStatus.parse", null, "optional file may be absent");
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        options.onError?.(new Error("Runner agent install status is unreadable."));
      return { format: 1, agents: {} };
    }
  }
  function states() {
    const agents = wanted()?.agents ?? [];
    if (!agents.length) return [];
    const status = readStatus();
    return agents.map(({ agent, id, version }) => {
      const receipt = status.agents[agent];
      const answered = receipt?.id === id ? receipt : undefined;
      const ready = answered?.status === "installed" && installedAgent(agent, host)?.id === id;
      const failed = answered?.status === "failed" ? answered.error || "The install failed." : null;
      const error = ready ? null : (failed ?? status.error ?? null);
      return {
        final: answered?.status === "failed" && answered.final === true,
        row: {
          agent,
          version,
          status: ready ? "current" : error === null ? "installing" : "failed",
          target: id,
          ...(error === null ? {} : { error: error.slice(0, 500) }),
        } satisfies RunnerInstalledAgent,
      };
    });
  }
  function write(text: string) {
    const partial = join(dirname(requests), `.agent-requests-${randomUUID()}.partial`);
    try {
      writeFileSync(partial, text, { mode: 0o600 });
      renameSync(partial, requests);
      writtenAt = now();
    } finally {
      rmSync(partial, { force: true });
    }
  }

  return {
    installed: (): RunnerInstalledAgent[] => states().map(({ row }) => row),
    /* Invariant: Without a list from Paws the agents stay as they are. An agent that is missing or damaged is asked for again every 2 minutes, because writing the file wakes the installer. */
    apply(text?: string): void {
      if (text !== undefined && text !== wanted()?.text) {
        const agents = readAgentList(text);
        write(text);
        list = { text, agents };
        return;
      }
      if (writtenAt !== null && now() - writtenAt < RETRY_EVERY_MS) return;
      const asked = wanted();
      if (asked && states().some(({ row, final }) => row.status !== "current" && !final))
        write(asked.text);
    },
  };
}

export type RunnerAgents = ReturnType<typeof openRunnerAgents>;
