import { SUPPORTED_AGENTS } from "../core";
import { journalCaught } from "../journal";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  openSync,
  readFileSync,
  readlinkSync,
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
  legacyAgent,
  RunnerAgentTargetsSchema,
  RunnerAgentVersionSchema,
  type RunnerInstalledAgent,
} from "../runner-protocol";

export const RUNNER_AGENTS_BASE = "/opt/paws-runner";
export const RUNNER_AGENT_REQUESTS = "/var/lib/paws-runner/agent-requests.json";
export const RUNNER_AGENT_STATUS = "/var/lib/paws-runner-agents/status.json";

const request = z.object({
  id: z.string(),
  version: RunnerAgentVersionSchema,
  status: z.enum(["installing", "waiting", "installed", "failed"]),
  sessions: z.number().int().min(0).max(1024).optional(),
  error: z.string().optional(),
  start: z
    .object({ adapter: z.string().length(64), review: z.string().length(64).optional() })
    .nullish(),
});
const StatusSchema = z.object({
  format: z.literal(1),
  agents: z.record(z.string(), z.object({ request: request.nullable().optional() })),
});

type InstalledProgram = Pick<RunnerInstalledAgent, "agent" | "version" | "implementation"> & {
  id?: string;
  target?: string;
};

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

/** Whether the installed program is the one Paws sent, and its launcher can start it now. */
export function agentProgramReady(
  program: InstalledProgram,
  host: { base?: string; status?: string } = {},
): boolean {
  const base = host.base ?? RUNNER_AGENTS_BASE;
  const { agent } = program;
  try {
    const status = readFileSync(host.status ?? RUNNER_AGENT_STATUS, "utf8");
    const receipt = StatusSchema.parse(JSON.parse(status)).agents[agent]?.request;
    if (
      receipt?.status !== "installed" ||
      receipt.id !== (program.target ?? program.id) ||
      receipt.version !== program.version ||
      !receipt.start
    )
      return false;
    const revision =
      program.implementation?.kind === "package" ? program.implementation.version : program.version;
    const folder = join(base, "plugin-agents", agent);
    if (readlinkSync(join(folder, "current")) !== revision) return false;
    const root = join(folder, revision);
    accessSync(join(base, "plugin-bin", agent), constants.X_OK);
    if (startChecksum(root, ".paws-program") !== receipt.start.adapter) return false;
    if (receipt.start.review === undefined) return true;
    accessSync(join(base, "plugin-review-bin", agent), constants.X_OK);
    return startChecksum(root, ".paws-review") === receipt.start.review;
  } catch (error) {
    journalCaught(error, "agents.agentProgramReady", null, "a missing program is not ready");
    return false;
  }
}

const REPAIR_EVERY_MS = 60_000;

export function openRunnerAgents(
  options: {
    base?: string;
    requests?: string;
    status?: string;
    onError?: (error: Error) => void;
    now?: () => number;
  } = {},
) {
  const base = options.base ?? RUNNER_AGENTS_BASE;
  const requests = options.requests ?? RUNNER_AGENT_REQUESTS;
  const statusPath = options.status ?? RUNNER_AGENT_STATUS;
  const now = options.now ?? Date.now;
  let written: string | null = null;
  let writtenAt = 0;
  let forwarded: z.infer<typeof RunnerAgentTargetsSchema> = [];

  function current(agent: string): string | null {
    try {
      const pointer = join(base, "agents", agent, "current");
      const target = readlinkSync(pointer);
      if (!statSync(pointer).isDirectory()) return null;
      return RunnerAgentVersionSchema.safeParse(target).success ? target : null;
    } catch (caughtError1) {
      journalCaught(caughtError1, "agents.current.readlinkSync", null);
      return null;
    }
  }
  function readStatus(): z.infer<typeof StatusSchema>["agents"] {
    try {
      return StatusSchema.parse(JSON.parse(readFileSync(statusPath, "utf8"))).agents;
    } catch (error) {
      journalCaught(error, "agents.readStatus.parse", null, "optional file may be absent");
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        options.onError?.(new Error("Runner agent install status is unreadable."));
      return {};
    }
  }

  return {
    installed(detailed = false): RunnerInstalledAgent[] | undefined {
      if (!existsSync(join(base, "agents"))) return undefined;
      const status = readStatus();
      const rows: RunnerInstalledAgent[] = [];
      const plugins = forwarded.filter((target) => !legacyAgent(target.agent));
      for (const agent of [...SUPPORTED_AGENTS, ...plugins.map((target) => target.agent)]) {
        const version = legacyAgent(agent) ? current(agent) : null;
        const target = forwarded.find((entry) => entry.agent === agent);
        const program = target && "program" in target ? target : undefined;
        const implementation = program?.implementation && {
          implementation: program.implementation,
        };
        // Invariant: Paws keeps the first current row, so a ready package goes before the built-in.
        const ready = program && agentProgramReady(program, { base, status: statusPath });
        if (ready)
          rows.push({
            agent,
            version: program.version,
            status: "current",
            target: program.id,
            ...implementation,
          });
        if (version !== null) rows.push({ agent, version, status: "current" });
        if (!target || ready || (version === null && !program)) continue;
        const done = status[agent]?.request;
        const answered = done?.id === target.id ? done : undefined;
        // Why: A refused request for the version already current must still reach Paws.
        if (!program && target.version === version && answered?.status !== "failed") {
          const confirmed = answered?.status === "installed" && answered.version === version;
          if (detailed && confirmed)
            rows.at(-1)!.implementation = { kind: "builtin", integrity: target.integrity };
          continue;
        }
        if (answered?.status === "failed")
          rows.push({
            agent,
            version: target.version,
            status: "failed",
            target: target.id,
            error: (answered.error ?? "").slice(0, 500) || "The install failed.",
            ...implementation,
          });
        else if (answered?.status === "waiting")
          rows.push({
            agent,
            version: target.version,
            status: "waiting",
            target: target.id,
            ...(answered.sessions === undefined ? {} : { sessions: answered.sessions }),
            ...implementation,
          });
        else
          rows.push({
            agent,
            version: target.version,
            status: "installing",
            target: target.id,
            ...implementation,
          });
      }
      return rows;
    },
    apply(targets: readonly unknown[]): void {
      const accepted = RunnerAgentTargetsSchema.parse(targets).filter(
        (target) => target.agent !== "grok",
      );
      const content = JSON.stringify({
        format: 1,
        requests: accepted.map((target) => {
          if (!("program" in target)) return target;
          const { package: name, command } = target.program;
          return { ...target, program: { package: name, command } };
        }),
      });
      /* Why: Written once after every start, so a switch still waiting when the host restarted
       * resumes.
       */
      if (content === written) {
        if (now() - writtenAt < REPAIR_EVERY_MS) return;
        const status = readStatus();
        const damaged = accepted.some(
          (target) =>
            "program" in target &&
            status[target.agent]?.request?.id === target.id &&
            status[target.agent]?.request?.status === "installed" &&
            !agentProgramReady(target, { base, status: statusPath }),
        );
        // Why: Writing the same requests again wakes the installer, which repairs what is damaged.
        if (!damaged) return;
      }
      const partial = join(dirname(requests), `.agent-requests-${randomUUID()}.partial`);
      try {
        writeFileSync(partial, content, { mode: 0o600 });
        renameSync(partial, requests);
        forwarded = accepted;
        written = content;
        writtenAt = now();
      } finally {
        rmSync(partial, { force: true });
      }
    },
  };
}

export type RunnerAgents = ReturnType<typeof openRunnerAgents>;
